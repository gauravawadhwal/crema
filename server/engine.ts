/**
 * Browser entry for the logic the web app runs without a server: the profile
 * catalog, ranking, rules recipes, dial-in rules and defaults. Bundled to
 * skin/engine.js as `window.CremaEngine` by scripts/build-engine.mjs.
 * Everything imported here must stay free of Node APIs and runtime zod.
 */
export { CATALOG, findProfile } from "./profiles/catalog.js";
export { beanTraits, rankProfiles, suggestRecipe } from "./profiles/match.js";
export { baseline, inferRoast, restOf } from "./recommend/rules.js";
export { rulesDialIn, rulesRecipe, strip, toPastShot, volumeStop, withTemperature } from "./recommend/local.js";
export { DEFAULT_MAINTENANCE, DEFAULT_PRESETS, DEFAULT_SETTINGS, GRIND_STEPS, SETUP_NOTES_LIMIT } from "./shared/defaults.js";
export { BUILT_IN_GRINDERS, GRINDER_NAME_LIMIT, MIN_GRINDER_STEP, grinderList, resolveGrinder, stepGrind, validGrinder } from "./shared/grinders.js";
export { RECIPE_LIMITS, recipeProblem } from "./shared/recipe-limits.js";
export { blindSim, outlineProfile, planAt, profileCurve, shotSim, simulateShot, stepDurations } from "./profiles/curve.js";
export { analyzeShot, shotFacts } from "./profiles/analysis.js";
export { SHOT_REVIEW_VERSION } from "./recommend/review-types.js";
export { rulesReview, rulesReviewResult } from "./recommend/review-local.js";
export { fullReviewTrace, summarizeReviewTrace, REVIEW_EVIDENCE_VERSION, REVIEW_POINT_LIMIT } from "./recommend/review-evidence.js";
export { historyCurveSentence } from "./recommend/review-history.js";
export {
  adoptPatch, afterStartSent, bagRemaining, gramsUsed, isStarting, loadDecision, near, NOT_READY, reconcileOutcome, recipeMatches,
  mergeRecord, recommendPatch, saveBeanPatch, refetchImagePatch, productImageMessage, pruneNewRows, sameGrind, shotAcrossOnLoss, shotRunning, INITIAL_SHOT_SAVE, saveFrame, saveFrameLost, saveShotEnd, saveShotStart, saveUnknown, shotSaving, snapshotDecision, socketFrame, socketLost, startGate, startSettled, startSteps, trackNewRows, waitingForRecipe,
  plainError, steadyWeightFlow, stepProgress, stepTimes, stopReason,
  formatModelName, formatReviewSource, formatChainProvider, formatActiveProvider,
  parseSemver, compareVersions, isNewerVersion, shouldCheckUpdateOnWake, classifySkinUpdate, WAKE_UPDATE_COOLDOWN_MS,
  SCALE_POWER_MODES, CHARGING_MODES, NIGHT_MINUTE_MIN, NIGHT_MINUTE_MAX, DECAID_SETTING_KEYS,
  minutesToTime, timeToMinutes, validateDecaidSetting, formatChargingState,
  STOP_LOOKAHEAD_DEFAULT, STOP_LOOKAHEAD_MIN, STOP_LOOKAHEAD_MAX, STOP_LOOKAHEAD_STEP,
  STOP_TUNING_MIN_SHOTS, STOP_TUNING_MAX_SHOTS, DEFAULT_STOP_TUNING,
  profileStopKey, isValidWeightFlowMultiplier, validateWeightFlowMultiplier, clampWeightFlowMultiplier,
  normalizeStopTuningConfig, mergeStopTuningRecord, measureStopShot, fitStopModel,
  suggestProfileStopTuning, summarizeStopTuning, planManualStopApply, planProfileStopApply, planStopUndo,
  applyProfileStopTuning, autoApplyProfileStopTuning, undoStopTuningChange,
  INITIAL_SCALE_READING, INITIAL_SCALE_DEVICE, SCALE_RECONNECT_INITIAL_MS, SCALE_RECONNECT_MAX_DELAY_MS, SCALE_RECONNECT_MAX_ATTEMPTS, SCALE_SCAN_GRACE_MS,
  scaleSnapshotUpdate, parseDevicesScale, scalePhase, scaleBackoffDelay, scaleReconnectDecision, scaleView, scalePourNote,
  chartTimeFromX, scrubSample,
  planBrewAgain, snapGrind,
  doseProgress,
  isEspresso,
  FLUSH_X5_TITLE, FLUSH_X5_SETTLE_MS, findFlushX5, flushX5Load, flushX5Next, flushX5Outline, flushX5Progress, flushX5Record, isFlushX5,
} from "./control/index.js";
