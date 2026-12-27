#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum CreativeKind {
    #[default]
    None,
    Hdf,
    Halation,
    LightLeak,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CreativeSpec {
    pub kind: CreativeKind,
    pub level: u8,
    pub strength: Option<f64>,
    pub seed: u16,
}

impl Default for CreativeSpec {
    fn default() -> Self {
        Self {
            kind: CreativeKind::None,
            level: 2,
            strength: None,
            seed: 1,
        }
    }
}

impl CreativeSpec {
    pub fn is_identity(&self) -> bool {
        self.kind == CreativeKind::None || self.strength == Some(0.0)
    }

    pub(crate) fn gain(&self, levels: [i32; 3]) -> i32 {
        let Some(strength) = self.strength else {
            return levels[usize::from(self.level.clamp(1, 3) - 1)];
        };
        let position = strength.clamp(0.0, 100.0) * 3.0 / 100.0;
        let segment = (position as usize).min(2);
        let lower = if segment == 0 { 0 } else { levels[segment - 1] };
        let delta = levels[segment] - lower;
        lower + (f64::from(delta) * (position - segment as f64)).round() as i32
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum DualMode {
    #[default]
    DblxAvg,
    DblxBright,
    DblxDark,
    DblxScreen,
    WideDiptych,
    CloneShot,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DualSpec {
    pub mode: DualMode,
    pub swap: bool,
    pub offset_a: f64,
    pub offset_b: f64,
    pub split: f64,
    pub feather: f64,
}

impl Default for DualSpec {
    fn default() -> Self {
        Self {
            mode: DualMode::DblxAvg,
            swap: false,
            offset_a: 0.0,
            offset_b: 0.0,
            split: 0.5,
            feather: 64.0 / 4288.0,
        }
    }
}
