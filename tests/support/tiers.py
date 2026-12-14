"""测试分层辅助（gate 默认合并门禁 vs full 全量矩阵）。

环境变量 ``GXR_TEST_TIER`` 控制档位：
- ``gate``（默认）：保留全部功能/边界/对拍/回归断言与相机单元覆盖，把重复大样本矩阵按确定性分层抽样缩减到 15 分钟红线内；
- ``full``：运行 100% 原始全量样本与完整参数矩阵（用于 ``make check-full`` / 夜间全量 / 发布核验）。
"""

from __future__ import annotations

import os
from collections import defaultdict
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TypeVar

T = TypeVar("T")


def tier() -> str:
    raw = os.environ.get("GXR_TEST_TIER", "gate").strip().lower()
    return "full" if raw == "full" else "gate"


def is_full() -> bool:
    return tier() == "full"


def stratified_pick(items: Sequence[T], limit: int, key: Callable[[T], str]) -> list[T]:
    """按分组键做确定性轮询分层抽样，保证每个相机单元/子目录在 gate 档都有覆盖。"""
    if limit <= 0 or len(items) <= limit:
        return list(items)
    buckets: dict[str, list[T]] = defaultdict(list)
    order: list[str] = []
    for item in items:
        group = key(item)
        if group not in buckets:
            order.append(group)
        buckets[group].append(item)
    picked: list[T] = []
    idx = 0
    while len(picked) < limit:
        progressed = False
        for group in order:
            bucket = buckets[group]
            if idx < len(bucket):
                picked.append(bucket[idx])
                progressed = True
                if len(picked) >= limit:
                    break
        if not progressed:
            break
        idx += 1
    return picked


def tier_pick(items: Sequence[T], gate_limit: int, key: Callable[[T], str] | None = None) -> list[T]:
    """full 档返回全部，gate 档按上限确定性抽样。"""
    if is_full() or len(items) <= gate_limit:
        return list(items)
    if key is not None:
        return stratified_pick(items, gate_limit, key)
    if gate_limit <= 0:
        return []
    if gate_limit == 1:
        return [items[0]]
    n = len(items)
    indices = [round(i * (n - 1) / (gate_limit - 1)) for i in range(gate_limit)]
    seen: set[int] = set()
    out: list[T] = []
    for i in indices:
        if i not in seen:
            seen.add(i)
            out.append(items[i])
    return out


def folder_group(path: Path) -> str:
    """从拍摄路径提取顶层单元/批次目录名用于分层抽样。"""
    parts = path.parts
    if "captures" in parts:
        pos = parts.index("captures")
        if pos + 1 < len(parts):
            return parts[pos + 1]
    return path.parent.name


# 重型真实大尺寸 DNG / card250 多图浏览器验收与跨引擎多视口穷举文件（单文件实测 > 55s）。
# 核心算法对拍仍由 gate 档 Rust/WASM 原生测试与 22 个核心快速浏览器文件（约 77 个浏览器用例）覆盖；
# 这些重型浏览器验收文件挪到 full 档（GXR_TEST_TIER=full / make check-full / nightly），零删除。
# 注意：conftest.py 仅对同时标有 browser_serial 且非 exclusive 的用例生效，绝不跳过同文件内的单元或 exclusive 用例。
FULL_ONLY_BROWSER_FILES: frozenset[str] = frozenset(
    {
        "tests/test_frame_cards_browser.py",
        "tests/test_frame_logo_entry_browser.py",
        "tests/test_frame_sheets_fit_browser.py",
        "tests/test_g250.py",
        "tests/test_g262.py",
        "tests/test_g266.py",
        "tests/test_halfframe_p0.py",
        "tests/test_halfframe_p1a_editor_browser.py",
        "tests/test_halfframe_p1b_ui_browser.py",
        "tests/test_mobile_big_screen_browser.py",
        "tests/test_mobile_camera_recipe_browser.py",
        "tests/test_mobile_camfiles_once.py",
        "tests/test_mobile_crop_fill_browser.py",
        "tests/test_mobile_decor_drafts_browser.py",
        "tests/test_mobile_default_calib.py",
        "tests/test_mobile_desktop_copy_browser.py",
        "tests/test_mobile_desktop_download_browser.py",
        "tests/test_mobile_desktop_import_browser.py",
        "tests/test_mobile_desktop_keys_browser.py",
        "tests/test_mobile_desktop_layout_browser.py",
        "tests/test_mobile_desktop_stage_browser.py",
        "tests/test_mobile_desktop_zip_browser.py",
        "tests/test_mobile_editor_band_browser.py",
        "tests/test_mobile_fast_export_browser.py",
        "tests/test_mobile_folder_pick_browser.py",
        "tests/test_mobile_frame_logo_pref_browser.py",
        "tests/test_mobile_grid_format_browser.py",
        "tests/test_mobile_halfframe_export_browser.py",
        "tests/test_mobile_ipad_a_browser.py",
        "tests/test_mobile_ipad_webkit.py",
        "tests/test_mobile_lut_deck_390.py",
        "tests/test_mobile_lut_landscape_browser.py",
        "tests/test_mobile_lut_menu_webkit.py",
        "tests/test_mobile_lut_switch_finetune.py",
        "tests/test_mobile_perf_startup_browser.py",
        "tests/test_mobile_phone_landscape_parity_browser.py",
        "tests/test_mobile_r5_dat.py",
        "tests/test_mobile_ready_slot_browser.py",
        "tests/test_mobile_samename_browser.py",
        "tests/test_mobile_stale_export_browser.py",
        "tests/test_mobile_tone_knob_live_browser.py",
        "tests/test_mobile_ui_browser.py",
        "tests/test_mobile_ui_crop_browser.py",
        "tests/test_mobile_ui_curve_drag_browser.py",
        "tests/test_mobile_ui_export_browser.py",
        "tests/test_mobile_ui_export_curves_browser.py",
        "tests/test_mobile_ui_export_hdr_browser.py",
        "tests/test_mobile_ui_frame_browser.py",
        "tests/test_mobile_ui_frame_export_browser.py",
        "tests/test_mobile_ui_group_parity_browser.py",
        "tests/test_mobile_ui_lut_browser.py",
        "tests/test_mobile_ui_regress_browser.py",
        "tests/test_mobile_ux_dock_fullscreen_browser.py",
        "tests/test_mobile_ux_export_presets_browser.py",
        "tests/test_mobile_ux_final_editor_browser.py",
        "tests/test_mobile_ux_frame_entry_browser.py",
        "tests/test_mobile_ux_hints_sliders_browser.py",
        "tests/test_mobile_ux_recipe_wall_browser.py",
        "tests/test_mobile_ux_same_as_prev_browser.py",
        "tests/test_mobile_ux_undo_compare_browser.py",
        "tests/test_off_image_mobile_browser.py",
    }
)


# 重型计算类用例清单（11-30 基线与 task-708 双重实测均 ≥ 5s 的真实 DNG 差分对拍、外场多图导出、多轮非线性配方拟合与桌面重型渲染）。
# 安全/完整性边界、隐私金丝雀、坏 DNG 回退、5 类 WASM 原生对拍及全部 < 5s 用例均留在 gate 档；此清单内用例仅挪到 full 档，零删除。
FULL_ONLY_COMPUTE_NODEIDS: frozenset[str] = frozenset(
    {
        "tests/test_clone_coverage.py::test_lut_jobs_worker_and_recipes",
        "tests/test_clone_coverage.py::test_worker_result_files_and_parent_watch",
        "tests/test_core_parity_camera_recipe.py::test_camera_recipe_real_captures_cli_wasm_desktop_parity",
        "tests/test_core_parity_color.py::test_apply_and_tones_match_python",
        "tests/test_core_parity_color.py::test_bake_matches_python_on_synthetic_models",
        "tests/test_core_parity_color.py::test_golden_knob_list_matches_python",
        "tests/test_core_parity_color.py::test_predict_matches_python_on_synthetic_models",
        "tests/test_core_parity_color.py::test_real_dngs_apply_matches_python",
        "tests/test_core_parity_color.py::test_real_packs_and_bakes_match_python",
        "tests/test_core_parity_color_looks.py::test_g158_reported_looks_default_and_minmax[M9 STD]",
        "tests/test_core_parity_color_looks.py::test_g158_reported_looks_default_and_minmax[QianXi A]",
        "tests/test_core_parity_color_looks.py::test_g158_reported_looks_default_and_minmax[instax mini]",
        "tests/test_core_parity_color_looks.py::test_oracle_negative_controls_restoring_host_kernels_fail",
        "tests/test_core_parity_drift_pins.py::test_pinned_hdr_layer_host_tan",
        "tests/test_core_parity_drift_pins.py::test_pinned_raw_neutral_base_host_powf",
        "tests/test_core_parity_export_meta.py::test_real_jpgs_and_dngs_exact_parity",
        "tests/test_core_parity_export_pipeline.py::test_complete_real_arrays",
        "tests/test_core_parity_export_pipeline_hdr.py::test_hdr_real_pairs_match_export_finish[1600]",
        "tests/test_core_parity_export_pipeline_hdr.py::test_hdr_real_pairs_match_export_finish[None]",
        "tests/test_core_parity_export_pipeline_hdr.py::test_hdr_reasons_on_crafted_shots",
        "tests/test_core_parity_export_pipeline_prepare.py::test_e2e_camera_jpg_shots_match_export_finish",
        "tests/test_core_parity_export_pipeline_prepare.py::test_output_sizes_match_desktop",
        "tests/test_core_parity_export_pipeline_raw.py::test_lut_branches_real_pairs",
        "tests/test_core_parity_export_pipeline_raw.py::test_raw_branches_real_pairs_match_export_finish",
        "tests/test_core_parity_export_source.py::test_color_image_every_branch[all]",
        "tests/test_core_parity_export_source.py::test_color_image_every_branch[jlaunch]",
        "tests/test_core_parity_export_source.py::test_color_image_real_pairs_full_size",
        "tests/test_core_parity_export_source.py::test_full_size_recipe_render_real_dngs",
        "tests/test_core_parity_export_source.py::test_full_size_render_with_owner_pack",
        "tests/test_core_parity_export_source.py::test_lut_branches_and_errors",
        "tests/test_core_parity_export_source.py::test_lut_full_size_real",
        "tests/test_core_parity_export_source.py::test_plan_matches_python[all]",
        "tests/test_core_parity_frame.py::test_cjk_fit_thresholds_for_every_instant_format_equal_the_oracle",
        "tests/test_core_parity_frame.py::test_cjk_repro_3148_square_equals_the_oracle",
        "tests/test_core_parity_frame.py::test_cjk_repro_3302_square_equals_the_oracle",
        "tests/test_core_parity_frame.py::test_cjk_repro_3315_square_equals_the_oracle",
        "tests/test_core_parity_frame.py::test_frame_layouts_match_python_for_every_style",
        "tests/test_core_parity_frame.py::test_geometry_path_stamp_sizes_are_recorded",
        "tests/test_core_parity_geometry.py::test_final_box_matches_python_exact[2848-4288-geom_dict4-rect4-3:2]",
        "tests/test_core_parity_geometry.py::test_final_box_matches_python_exact[2848-4288-geom_dict5-None-None]",
        "tests/test_core_parity_geometry.py::test_final_box_on_real_dng_dimensions",
        "tests/test_core_parity_geometry.py::test_header_value_matches_python[size5-geom_dict5]",
        "tests/test_core_parity_hdr.py::test_real_pair_flow[R8052609.DNG]",
        "tests/test_core_parity_hdr_fft.py::test_allocation_failure_is_a_core_error",
        "tests/test_core_parity_hdr_fft.py::test_real_high_ev_pair_full_search_matches_python",
        "tests/test_core_parity_hdr_review.py::test_rule2_allocations_fail_as_core_errors",
        "tests/test_core_parity_hdr_track.py::test_begin_jpeg_header_validation_matches_python",
        "tests/test_core_parity_hdr_track.py::test_begin_on_real_pairs_matches_python_bit_for_bit",
        "tests/test_core_parity_hdr_track_finish.py::test_e2e_real_pairs_match_export_finish[1600]",
        "tests/test_core_parity_hdr_track_finish.py::test_e2e_real_pairs_match_export_finish[None]",
        "tests/test_core_parity_ink_backdrop.py::test_blurred_background_real_photos_all_ratios",
        "tests/test_core_parity_ink_backdrop.py::test_rng_pcg64_and_ziggurat_ten_million_draws_bitwise_and_gates",
        "tests/test_core_parity_ink_text.py::test_gate_a_dehinted_masks_exact",
        "tests/test_core_parity_ink_text.py::test_real_dseg7_autohinted_within_gate_b_bounds[3693]",
        "tests/test_core_parity_ink_text_gate_b.py::test_gate_b_real_fonts_attributed_and_bounded",
        "tests/test_core_parity_jpeg.py::test_real_exported_arrays_gate_a_and_b",
        "tests/test_core_parity_jpeg_optimize.py::test_real_photos_whole_file",
        "tests/test_core_parity_jpeg_sweep.py::test_jpeg_header_differential_sweep_full",
        "tests/test_core_parity_lut.py::test_gpu_display_table_with_shaper_matches_python_bytes",
        "tests/test_core_parity_lut.py::test_json_nesting_limit",
        "tests/test_core_parity_lut.py::test_threshold_cube_full_256_gpu_table_and_blas_point",
        "tests/test_core_parity_lut.py::test_wasm_matches_native_lut[None]",
        "tests/test_core_parity_lut.py::test_wasm_matches_native_lut[amplified-25]",
        "tests/test_core_parity_lut.py::test_wasm_matches_native_lut[case-0-1]",
        "tests/test_core_parity_lut.py::test_wasm_matches_native_lut[case-1-0]",
        "tests/test_core_parity_raster.py::test_finish_array_real_photos_parity",
        "tests/test_core_parity_resample.py::test_uint8_real_exports_fit_size_lanczos",
        "tests/test_core_parity_resolve.py::test_real_dats_listing_controls_and_resolve_parity",
        "tests/test_core_wasm_matches_native.py::test_wasm_describe_and_half_codes_match_cli",
        "tests/test_crop_click_parity.py::test_a_box_dragged_into_a_corner_is_the_box_the_server_writes",
        "tests/test_crop_click_parity.py::test_the_box_drawn_on_click_is_the_box_the_server_writes",
        "tests/test_crop_handles_browser.py::test_crop_handles_are_painted_on_the_first_frame_without_pointer_input[gpu-no-preference]",
        "tests/test_crop_handles_browser.py::test_crop_handles_are_painted_on_the_first_frame_without_pointer_input[gpu-reduce]",
        "tests/test_crop_handles_browser.py::test_crop_handles_are_painted_on_the_first_frame_without_pointer_input[server-no-preference]",
        "tests/test_crop_handles_browser.py::test_crop_handles_are_painted_on_the_first_frame_without_pointer_input[server-reduce]",
        "tests/test_crop_property.py::test_random_writes_keep_the_stored_box_valid_and_fit_equals_plain_when_plain_works",
        "tests/test_crop_stored_box.py::test_a_small_original_box_is_stored_with_a_ratio_the_strict_check_accepts[2000-3001-geometry4]",
        "tests/test_crop_stored_box.py::test_a_small_original_box_is_stored_with_a_ratio_the_strict_check_accepts[4288-2848-geometry3]",
        "tests/test_custom_logo_browser.py::test_custom_logo_upload_preview_export_defaults_copy_paste_undo_and_manage_in_pinned_browser",
        "tests/test_custom_logo_browser.py::test_logo_image_outage_recovers_and_shows_a_hint",
        "tests/test_edit_fuzz.py::test_random_crop_and_geometry_interleavings_end_consistent",
        "tests/test_edit_fuzz.py::test_same_seeds_give_the_same_request_traces_whatever_the_process_count",
        "tests/test_engine_render.py::test_render_equals_the_research_model_pixel_for_pixel",
        "tests/test_engine_render.py::test_render_matches_the_original_preview_frames",
        "tests/test_frame_navigation_browser.py::test_the_stage_survives_navigation_with_the_server_preview",
        "tests/test_frame_navigation_browser.py::test_the_stage_survives_navigation_with_the_webgpu_preview",
        "tests/test_frame_output_browser.py::test_frame_ratio_and_size_change_locally_and_match_export[no-preference]",
        "tests/test_frame_output_browser.py::test_frame_ratio_and_size_change_locally_and_match_export[reduce]",
        "tests/test_frame_output_browser.py::test_frame_ratio_updates_while_the_server_preview_is_decoding[no-preference]",
        "tests/test_frame_output_browser.py::test_frame_ratio_updates_while_the_server_preview_is_decoding[reduce]",
        "tests/test_full_fit_contexts.py::test_archived_numeric_source_builds_through_isolated_cli",
        "tests/test_full_recipe_flow.py::test_actual_full_worker_saved_reference_restart_gpu_and_export",
        "tests/test_full_recipe_solver.py::test_actual_full_solver_and_holdout_isolation",
        "tests/test_g152.py::test_all_file_selections_save_render_and_export",
        "tests/test_g256.py::test_hf256_three_units_pair_compose_export_and_gallery",
        "tests/test_g256_seam.py::test_f1_upgrade_old_verdicts_and_neighbor_memo_pairs_mount",
        "tests/test_g258.py::test_hf258_different_recipe_pair_server_export_hdr_and_user_pick",
        "tests/test_g266.py::test_g266_recipe_tags_ui_and_export_match_g262",
        "tests/test_gpu_api.py::test_display_lut_table_is_the_production_function_on_every_input",
        "tests/test_gpu_api.py::test_lut_delete_reimport_and_space_change_get_a_new_table",
        "tests/test_gpu_api.py::test_lut_table_endpoint",
        "tests/test_gpu_export_size.py::test_full_size_box_is_the_exported_photo_size[3:2-plain]",
        "tests/test_gpu_export_size.py::test_full_size_box_is_the_exported_photo_size[none-plain]",
        "tests/test_gpu_harness.py::test_pending_engine_creation_reports_the_stalled_phase",
        "tests/test_gpu_parity.py::test_gpu_matches_python[raw12_tone]",
        "tests/test_gpu_warp_parity.py::test_gpu_warp_matches_python[land_vertical_pos]",
        "tests/test_halfframe_p0.py::test_non_diptych_exports_match_baseline_hashes",
        "tests/test_halfframe_p0_store.py::test_pre_backfill_multi_row_no_decode_and_render_export_batch_hdr_lut",
        "tests/test_halfframe_p1a.py::test_pair_with_jpeg_only_photo1_exports_camera_jpg_and_rejects_raw_edits_with_409",
        "tests/test_halfframe_p1a_field.py::test_e2e_pair_raw_composite_modes_prefs_batch_and_hdr_refusal",
        "tests/test_halfframe_p1a_field.py::test_field_detection_all_four_folders_and_negative_controls",
        "tests/test_halfframe_p1a_field.py::test_full_res_rerender_all_three_card250_pairs",
        "tests/test_halfframe_p1a_field.py::test_non_pair_second_exports_byte_identical_to_base_1e8e9ac",
        "tests/test_halfframe_p1a_field.py::test_pair_editor_gates_paste_and_local_recipe",
        "tests/test_halfframe_p1b_gpu.py::test_synthetic_pair_gpu_parity_all_orientations_and_modes",
        "tests/test_halfframe_p1c.py::test_stale_v2_unsupported_does_not_block_pair_and_pair_unsupported_is_respected",
        "tests/test_halfframe_p1c_field.py::test_field_card250_all_three_pairs_derived_hdr",
        "tests/test_halfframe_p1c_field.py::test_field_card250_export_hdr_diptych_singles_both_and_gain_sanity",
        "tests/test_halfframe_p1c_field.py::test_field_card250_photo5_wrong_dng_refused_without_first_jpeg",
        "tests/test_halfframe_p1c_field.py::test_field_non_pair_hdr_outputs_byte_identical_to_base_ee33a95",
        "tests/test_hdr.py::test_real_mount_samples[R8051532]",
        "tests/test_hdr_preview_canvas.py::test_hdr_canvas_real_photo_keeps_sdr_brightness_where_gain_is_one",
        "tests/test_hf_render_cache.py::test_abandoned_full_render_stops_and_newer_render_gets_right_bytes",
        "tests/test_hf_render_cache.py::test_edited_pair_full_render_after_edit_is_miss_with_new_bytes",
        "tests/test_hf_render_cache.py::test_edited_pair_full_render_twice_is_miss_then_hit_with_equal_bytes",
        "tests/test_import.py::test_kill_the_process_20_times",
        "tests/test_library_browser.py::test_day_export_count_uses_the_complete_list_before_a_late_dates_response",
        "tests/test_library_browser.py::test_library_selection_navigation_export_scope_and_cover_pixels",
        "tests/test_look_cards_browser.py::test_look_cards_with_the_server_preview",
        "tests/test_look_cards_browser.py::test_look_cards_with_the_webgpu_preview",
        "tests/test_lut.py::test_calibrated_28mm_and_mount_can_start_a_fit",
        "tests/test_lut.py::test_full_flow_fit_save_apply_and_manage_recipes",
        "tests/test_lut.py::test_representable_target_is_recovered_exactly[01-amount-warm]",
        "tests/test_lut.py::test_representable_target_is_recovered_exactly[05-tone-sat]",
        "tests/test_lut.py::test_saved_recipe_reports_a_filename_guess",
        "tests/test_lut.py::test_search_only_uses_menu_legal_levels",
        "tests/test_lut.py::test_target_from_a_real_cube_file_is_matched_as_well_as_the_truth",
        "tests/test_lut_fit_jobs.py::test_a_result_published_after_a_missed_read_is_picked_up_on_the_next_poll",
        "tests/test_lut_fit_jobs.py::test_a_worker_without_a_result_reports_its_exit_and_alerts_once[-9]",
        "tests/test_lut_fit_jobs.py::test_worker_publishes_its_result_between_the_status_read_and_exit_check[done]",
        "tests/test_lut_library.py::test_generated_recipe_keeps_attribution_after_lut_deletion",
        "tests/test_lut_library.py::test_space_override_preserves_frozen_completed_fit_and_manual_is_not_guessed",
        "tests/test_lut_library.py::test_space_override_stops_a_running_job",
        "tests/test_lut_page.py::test_explicit_50mm_selection_preserves_existing_recipe_bytes_and_reports_unit",
        "tests/test_lut_page_browser.py::test_lut_defaults_units_save_and_above_fold_in_pinned_browser",
        "tests/test_mobile_ui_hdr_preview_parity.py::test_preview_grid_matches_the_export_path",
        "tests/test_panel_layout.py::test_adjust_reset_never_overlaps_the_curve_at_any_panel_size",
        "tests/test_panel_layout.py::test_frame_default_button_never_overlaps_the_last_style_card",
        "tests/test_paste_browser.py::test_copy_and_paste_in_a_real_browser",
        "tests/test_paste_record_race_browser.py::test_copy_paste_click_during_record_load_is_kept",
        "tests/test_render.py::test_api_export_prediction_names_labels_and_sources",
        "tests/test_render.py::test_chroma_bake_error_budget_on_all_24_recipes[1600]",
        "tests/test_render.py::test_chroma_bake_error_budget_on_all_24_recipes[200]",
        "tests/test_render.py::test_exact_chain_with_default_params_equals_unit_predict",
        "tests/test_render.py::test_frozen_chain_still_reproduces_e0_golden_frames",
        "tests/test_single_render_cache.py::test_edited_single_full_render_after_edit_is_miss_with_new_bytes",
        "tests/test_single_render_cache.py::test_edited_single_full_render_twice_is_miss_then_hit_with_equal_bytes",
        "tests/test_single_render_cache.py::test_preview_entries_survive_a_burst_of_full_renders",
        "tests/test_single_render_cache.py::test_single_full_render_lut_or_logo_change_is_miss",
        "tests/test_stamp_border_browser.py::test_polaroid_border_stamp_is_saved_and_previewed",
        "tests/test_unit_calibration.py::test_calibrated_units_finish_a_real_fit_and_save_their_own_recipe[finish-during-poll-l08firm]",
        "tests/test_unit_calibration.py::test_calibrated_units_finish_a_real_fit_and_save_their_own_recipe[normal-poll-qlaunch]",
        "tests/test_viewer_browser.py::test_frame_clicks_send_no_render_even_when_the_stage_render_is_slow",
        "tests/test_viewer_browser.py::test_rotate_after_auto_and_one_press_undo_in_a_real_browser",
        "tests/test_warp_browser.py::test_dragging_perspective_and_distortion_never_waits_for_the_server",
        "tests/test_warp_browser.py::test_dragging_with_the_server_preview_is_unchanged",
    }
)


def is_full_only_browser(nodeid: str) -> bool:
    """判断收集到的 nodeid 是否属于 full 档重型浏览器验收清单。"""
    file_part = nodeid.split("::", 1)[0]
    return file_part in FULL_ONLY_BROWSER_FILES


def is_full_only_compute(nodeid: str) -> bool:
    """判断收集到的计算类 nodeid 是否属于 full 档重型真实样本/多轮拟合清单。"""
    if nodeid in FULL_ONLY_COMPUTE_NODEIDS:
        return True
    base = nodeid.split("[", 1)[0]
    return base.endswith("::test_render_equals_the_research_model_pixel_for_pixel") and base in FULL_ONLY_COMPUTE_NODEIDS
