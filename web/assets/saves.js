// 保存队列：每张照片一份，按照片 id 存在模块里，不挂在可销毁的 ed 上（R04）。
// 切图时 disposeEdit() 只停预览，已经排队的写入照常写完，成功或失败都有明确结果。
// 每一笔写入在入队时就绑定照片 id 和要改的内容；expected_rev 取这份记录上的 rev（前一笔写完后的版本），
// 编辑（PUT /edit）和裁剪（PUT /crop）共用一个 rev。
// 写入失败不吞掉：记在 failed 里，flushPhotos() 据此拒绝，导出随之停止（R05）；界面上给「重试」和「放弃修改」。

import { api } from './api.js';
import { emit } from './state.js';
import { toast, toastError } from './dom.js';

// 排在前面的几何没写成功，后面的框就不写了（见 writeSave）
export class Skipped extends Error {
  constructor() {
    super('前面的几何没有保存，这一笔先不写。');
    this.code = 'skipped';
  }
}

// 服务器说「这个框的形状不对」（比例不符、超出画面、太小）。别的失败（断网、500、版本冲突）不是框的问题。
const SHAPE_REJECTED = new Set(['ratio_mismatch', 'crop_outside_image', 'bad_rect', 'too_small']);

const records = new Map();
const URLS = { edit: (id) => `/api/photos/${id}/edit`, crop: (id) => `/api/photos/${id}/crop` };

function notifyFailure(rec, fallback = '无法保存修改。') {
  if (!rec.failed) return null;
  const previous = rec.failureToast;
  if (previous?.current() && previous.close.el.isConnected && !previous.close.el.classList.contains('leaving')) return previous.close;
  previous?.close();
  const failure = rec.failed;
  const { crop, edit, stale, error } = failure;
  const gen = rec.gen;
  const current = () => rec.gen === gen && rec.failed === failure && failure.crop === crop
    && failure.edit === edit && failure.stale === stale && failure.error === error;
  const choose = (run) => () => { if (current()) return run(); };
  const cropGen = rec.fieldGen.crop || 0;
  const actions = failure.cropShape && crop ? [
    { label: '收进画面', run: choose(() => retrySaves(rec.id, { fitCrop: crop, cropGen })) },
    { label: '恢复已保存的框', run: choose(() => restoreSavedCrop(rec.id, crop, cropGen)) },
  ] : [{ label: '重试', run: choose(() => retrySaves(rec.id)) }];
  const close = toastError(error, fallback, { actions });
  rec.failureToast = close ? { current, close } : null;
  return close;
}

export function saveRecord(id) {
  let r = records.get(id);
  if (!r) {
    // gen：每排进一笔写入加一。读编辑记录的一方据此判断读到的是不是已经过时（F04）
    // fieldGen：每个字段（编辑的 recipe、adjust、curve…，裁剪整体记作 crop）排进过几笔写入。
    // 重试写完时据此判断界面上这个字段有没有更新的修改（N02、V01）
    r = { id, date: null, rev: null, tail: Promise.resolve(), pending: 0, gen: 0, fieldGen: {}, failed: null, savedAt: 0, retrying: null, failureToast: null };
    records.set(id, r);
  }
  return r;
}

// 保存状态：idle（这次没改过）、saving、saved、failed。界面订阅 save-status 事件
export function saveStatus(id) {
  const r = records.get(id);
  if (!r) return 'idle';
  if (r.pending) return 'saving';
  if (r.failed) return 'failed';
  return r.savedAt ? 'saved' : 'idle';
}

function announce(r) {
  if (r.failureToast && !r.failureToast.current()) {
    r.failureToast.close();
    r.failureToast = null;
  }
  if (r.failed && !r.pending && !r.failureToast) notifyFailure(r);
  emit('save-status', { id: r.id, status: saveStatus(r.id) });
}

// 写入排队：同一张照片一次只写一个，写完再写下一个。
// 返回的 Promise 兑现为 true / false（这一笔有没有写进去），不会抛出；失败记在 record.failed。
// 队列本身在失败后照常接受下一笔（下一笔不会因为前一笔失败而被跳过）。
export function enqueue(rec, job) {
  rec.pending += 1;
  rec.gen += 1;
  announce(rec);
  const run = rec.tail.then(async () => {
    let ok = false;
    try {
      await job();
      ok = true;
    } catch {
      ok = false;
    }
    rec.pending -= 1;
    if (ok) rec.savedAt = Date.now();
    announce(rec);
    return ok;
  });
  rec.tail = run.then(() => undefined);
  return run;
}

function recordFailure(rec, kind, body, error) {
  const f = rec.failed || { edit: null, crop: null, error: null };
  if (kind === 'edit') f.edit = { ...(f.edit || {}), ...body };
  else {
    f.crop = body;
    f.cropShape = SHAPE_REJECTED.has(error && error.code); // 服务器说这个框本身不对（形状、范围、太小）：之后几何写成功了也还是不对，不能改成 fit 蒙混过去
  }
  if (!(error instanceof Skipped && f.error)) f.error = error; // 跳过的那一笔不盖掉真正的原因
  rec.failed = f;
}

// 后面写成功的键不用再重试（重试不能拿旧值盖掉新值）
function clearSucceeded(rec, kind, body) {
  const f = rec.failed;
  if (!f) return;
  if (kind === 'edit' && f.edit) {
    for (const k of Object.keys(body)) delete f.edit[k];
    if (!Object.keys(f.edit).length) f.edit = null;
  }
  // 没写进去的框是按更早的几何摆的，之后几何写成功了：这个框现在只是个目标，重试时让服务器收成最近的合格框。
  // 只限没写进去的原因不是「框本身不对」的（500、409、断网、跳过）；被服务器说形状不对的框，普通重试只提供恢复选择
  // （服务器收得下的话，fit 和普通写入的结果一模一样），不能拿旧几何的框去撞新的几何、一直被拒
  if (kind === 'edit' && 'geometry' in body && f.crop && f.crop.rect !== null && !f.cropShape) f.crop = { ...f.crop, fit: true };
  if (kind === 'crop') {
    f.crop = null;
    f.cropShape = false;
  }
  if (!f.edit && !f.crop && !f.stale) rec.failed = null;
}

// 一笔写入改到的字段：编辑按顶层键，裁剪整体算一个
function fieldsOf(kind, body) {
  return kind === 'edit' ? Object.keys(body) : ['crop'];
}

// 写一笔：kind 是 edit 或 crop；body 在这里复制一份（之后界面再改也不影响这一笔）。
// onOk(响应) / onFail(错误) 由调用方决定要不要更新界面（视图可能已经关了）。
export function writeSave(rec, kind, changes, { onOk = null, onFail = null } = {}) {
  const body = { ...changes };
  for (const f of fieldsOf(kind, body)) rec.fieldGen[f] = (rec.fieldGen[f] || 0) + 1;
  return enqueue(rec, async () => {
    try {
      // 框是按几何定的：排在前面的几何没写成功（还在失败记录里），这一笔写上去只会对着旧的几何算、被拒或被服务器编成居中框。
      // 先不写，留在失败记录里，重试时跟在几何后面写
      if (kind === 'crop' && rec.failed && rec.failed.edit && 'geometry' in rec.failed.edit) throw new Skipped();
      const r = await api(URLS[kind](rec.id), { method: 'PUT', body: { ...body, expected_rev: rec.rev } });
      rec.rev = r.rev;
      clearSucceeded(rec, kind, body);
      onOk?.(r);
    } catch (e) {
      recordFailure(rec, kind, body, e);
      if (!(e instanceof Skipped)) notifyFailure(rec);
      onFail?.(e);
      throw e;
    }
  });
}

export class SaveError extends Error {
  constructor(rec) {
    const reason = rec.failed && rec.failed.error && rec.failed.error.message;
    super(reason ? `有修改没有保存：${reason}` : '有修改没有保存。');
    this.code = 'unsaved';
    this.photoId = rec.id;
    this.data = (rec.failed && rec.failed.error && rec.failed.error.data) || null;
    this.retrySave = () => retrySaves(rec.id);
  }
}

// 导出前调用：等这些照片排着的写入都完成；任何一笔没写进去就拒绝（导出的必须是最新的修改）
export async function flushPhotos(ids) {
  for (const id of ids) {
    const rec = records.get(id);
    if (!rec) continue;
    await rec.tail;
    if (rec.failed) throw new SaveError(rec);
  }
}

// 「这一天的全部」导出前调用（F02）：这一天里所有这次改过的照片都要写完。
// 不知道是哪天拍的记录也算进来（宁可多等一张，也不拿旧编辑出图）。
export async function flushDate(date) {
  const ids = [...records.values()].filter((r) => !r.date || !date || r.date === date).map((r) => r.id);
  await flushPhotos(ids);
}

// 读这张照片的编辑记录（或裁剪），读到的必须是最新的：先等排着的写入，读的过程中又有写入就重读（F04）。
// read() 返回读到的内容；一直被新的写入打断（连续 5 次）就放弃并抛出，调用方保持现状。
// onStale(out)：读到的是过时的（读的过程中又有写入）会被丢掉重读，丢掉之前交给调用方看一眼
export async function readFresh(id, read, onStale = null) {
  const rec = saveRecord(id);
  for (let i = 0; i < 5; i += 1) {
    for (let w = 0; w < 20; w += 1) {
      const tail = rec.tail;
      await tail;
      if (rec.tail === tail && !rec.pending) break;
    }
    if (rec.pending) continue;
    const gen = rec.gen;
    const out = await read();
    if (rec.gen === gen && !rec.pending) return out;
    onStale?.(out);
  }
  throw new Error('这张照片正在保存，稍后再读。');
}

// 重试没写进去的修改（F01）：整个重试是保存队列里的一笔——先读服务端现在的 rev（失败可能是 409），
// 再把还没写进去的内容写回去。导出前的 flush 会等到这一笔做完。
// 失败记录一直保留到重试写成功；重试排队期间又写成功的新修改，会把同名的旧内容从失败记录里去掉，
// 所以重试只补写还没被新修改盖掉的部分，不会拿旧值覆盖新值。
// 每写成功一类（编辑或裁剪）就马上发 save-retried 事件，带上写入接口的回应（服务器上现在的内容）和可以采用的字段，
// 正在显示这张照片的视图直接用它更新，不再另外去读（F03；N02：另读一次可能失败，也可能盖掉更新的草稿）。
// 不等整笔重试都成功：编辑写进去、裁剪又失败时，写进去的编辑也要交给视图（V02）。
// 字段级判断（V01）：重试排队以后界面又写了某个字段，这个字段以界面为准，其余补写的字段照样采用。
export function retrySaves(id, { fitCrop = null, cropGen = null } = {}) {
  const rec = records.get(id);
  if (!rec || !rec.failed) return Promise.resolve(true);
  const chosenCrop = () => rec.failed?.crop === fitCrop && (rec.fieldGen.crop || 0) === cropGen;
  if (fitCrop && !chosenCrop()) return Promise.resolve(false);
  if (!fitCrop && rec.failed.cropShape && rec.failed.crop) {
    notifyFailure(rec)?.el.querySelector('button')?.focus();
    return Promise.resolve(false);
  }
  if (rec.retrying) return rec.retrying;
  const since = { ...rec.fieldGen };
  const put = async (kind, body) => {
    const r = await api(URLS[kind](id), { method: 'PUT', body: { ...body, expected_rev: rec.rev } });
    rec.rev = r.rev;
    clearSucceeded(rec, kind, body);
    const fields = fieldsOf(kind, body).filter((f) => (rec.fieldGen[f] || 0) === (since[f] || 0));
    emit('save-retried', { id, kind, response: r, fields, rev: rec.rev });
  };
  const job = async () => {
    if (!rec.failed) return;
    if (fitCrop && !chosenCrop()) return;
    if (!fitCrop && rec.failed.cropShape && rec.failed.crop) return;
    try {
      rec.rev = (await api(URLS.edit(id))).rev;
      if (fitCrop && !chosenCrop()) return;
      // 读的是执行时的失败记录（排队期间可能已经被新修改去掉了一部分）
      const wroteGeometry = !!(rec.failed && rec.failed.edit && rec.failed.edit.geometry);
      const wasRejected = !!(rec.failed && rec.failed.cropShape); // 这个框当初就是被服务器说「形状不对」才没写进去的
      if (rec.failed && rec.failed.edit) await put('edit', { ...rec.failed.edit });
      if (rec.failed && rec.failed.crop) {
        const box = { ...rec.failed.crop, ...(fitCrop ? { fit: true } : {}) };
        try {
          await put('crop', box);
        } catch (e) {
          // 只有「这次重试刚把这个框当初对着的几何写进去」才改成 fit：几何变了，框是按旧几何摆的，当目标让服务器收成最近的合格框。
          // 只重试一个框（拖的、缩放的）时，被拒就是被拒：服务器的理由照常提示，界面上的框原样留着，不能悄悄换成收小的框。
          if (wasRejected || !wroteGeometry || !SHAPE_REJECTED.has(e.code) || box.fit || box.rect === null) {
            // 只会设上，不会清掉：记录里还是那个被拒的框，一次 500 / 409 / 断网不能让它变成「可以 fit」（第九轮评审）
            if (rec.failed && SHAPE_REJECTED.has(e.code)) rec.failed.cropShape = true;
            throw e;
          }
          await put('crop', { ...box, fit: true });
        }
      }
    } catch (e) {
      if (rec.failed) rec.failed.error = e;
      throw e;
    }
  };
  rec.retrying = enqueue(rec, job).then(async (written) => {
    let ok = written;
    // 服务器上的裁剪读不回来（界面上的框没跟上）：重试就是再读一次，读到了才算完。
    // 读要等排着的写入（readFresh），所以放在这一笔写完以后，不能放在队列里的这一笔里面（会等自己）
    if (ok && rec.failed && rec.failed.stale && rec.reread) {
      try {
        await rec.reread();
        if (rec.failed) {
          rec.failed.stale = false;
          if (!rec.failed.edit && !rec.failed.crop) rec.failed = null;
        }
      } catch (e) {
        if (rec.failed) rec.failed.error = e;
        ok = false;
      }
    }
    rec.retrying = null;
    if (ok && !rec.failed) {
      toast('修改已保存', 'info');
    } else {
      notifyFailure(rec);
    }
    announce(rec);
    return ok && !rec.failed;
  });
  return rec.retrying;
}

// 只丢掉这一笔被拒的裁剪，不动别的未保存编辑。旧提示不能作用在后来排队的新框上。
function restoreSavedCrop(id, crop, cropGen) {
  const rec = records.get(id);
  const current = () => rec?.failed?.crop === crop && (rec.fieldGen.crop || 0) === cropGen;
  if (!rec || !current()) return Promise.resolve(false);
  let restored = false;
  return enqueue(rec, async () => {
    if (!current()) return;
    try {
      const response = await api(URLS.crop(id));
      if (!current()) return;
      rec.rev = response.rev;
      rec.failed.crop = null;
      rec.failed.cropShape = false;
      rec.failed.stale = false;
      if (!rec.failed.edit) rec.failed = null;
      emit('save-retried', { id, kind: 'crop', response, fields: ['crop'], rev: rec.rev });
      restored = true;
    } catch (e) {
      if (rec.failed) rec.failed.error = e;
      notifyFailure(rec, '无法读取已保存的裁剪框。');
      throw e;
    }
  }).then((ok) => {
    if (restored) toast('已恢复保存的裁剪框', 'info');
    return ok && restored;
  });
}

// 几何写进去了，但服务器收过的框读不回来：界面上的框和服务器的不是一个，不能算「已保存」（导出也会拒绝）。
// 记成失败，留一个再读一次的办法给「重试」。
export function markStale(id, error, reread) {
  const rec = saveRecord(id);
  const f = rec.failed || { edit: null, crop: null, error: null };
  f.stale = true;
  f.error = error;
  rec.failed = f;
  rec.reread = reread;
  notifyFailure(rec, '无法读取最新的裁剪框。');
  announce(rec);
}

// 之后重读成功了（界面的框已经是服务器的）：不用再「重试」，记录里只剩这一条就清掉
export function clearStale(id) {
  const rec = records.get(id);
  if (!rec || !rec.failed || !rec.failed.stale) return;
  rec.failed.stale = false;
  if (!rec.failed.edit && !rec.failed.crop) rec.failed = null;
  announce(rec);
}

// 放弃没写进去的修改（调用方随后按服务端的内容重读）
export function clearFailed(id) {
  const rec = records.get(id);
  if (!rec || !rec.failed) return;
  rec.failed = null;
  announce(rec);
}
