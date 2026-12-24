/**
 * When a finished shot is safely in Decaid's history. Decaid builds the shot's record
 * from the recipe it holds at that moment, up to 4 s after the machine stops, so a
 * recipe written before then files the shot under the next coffee. Crema keeps loads
 * waiting until Decaid says it has closed the shot, on `ws/v1/machine/shotState`, or
 * until a time limit when that stream has nothing to say. Pure: the stream, the timer
 * and the loads are in skin/app.js.
 */

/** Longer than Decaid's own limit (4 s), with room for a slow link. */
export const SHOT_SAVE_MS = 6000;

export interface ShotSave {
  /** Loads wait until then. Null when no shot is waiting to be saved. */
  until: number | null;
  /** Decaid is recording or closing a shot. Null when its stream hasn't said. */
  busy: boolean | null;
  /** Decaid was seen recording this shot, so its next quiet frame means saved. */
  ran: boolean;
}

export const INITIAL_SHOT_SAVE: ShotSave = { until: null, busy: null, ran: false };

/** A wait longer than the limit means the clock was set back meanwhile: don't sit it out. */
export const shotSaving = (s: ShotSave, now: number): boolean => s.until != null && now < s.until && s.until - now <= SHOT_SAVE_MS;

/** Crema opened, or lost sight of the machine for a while: a shot may have ended just before. */
export const saveUnknown = (s: ShotSave, now: number): ShotSave => ({ ...s, until: s.busy === false ? null : now + SHOT_SAVE_MS });

/** A shot started. Nothing is waiting any more: a running shot holds loads by itself. */
export const saveShotStart = (s: ShotSave): ShotSave => ({ until: null, busy: s.busy, ran: s.busy === true });

/** The machine left espresso. `saved`: the backend already gave the shot's id. */
export const saveShotEnd = (s: ShotSave, now: number, saved = false): ShotSave =>
  ({ ...s, until: saved || (s.ran && s.busy === false) ? null : now + SHOT_SAVE_MS });

const BUSY = ["preheating", "pouring", "stopping"], QUIET = ["idle", "finished"];

/** A frame from Decaid's shot stream. It sends the current state on connecting, and `finished` as it saves. */
export function saveFrame(s: ShotSave, state: unknown): ShotSave {
  if (BUSY.includes(String(state))) return { ...s, busy: true, ran: true };
  // Quiet after the machine stopped: saved, or Decaid never recorded it. Either way a load is safe.
  if (QUIET.includes(String(state))) return { ...s, busy: false, until: null };
  return s;
}

/** The shot stream closed, so what it last said may be out of date. */
export const saveFrameLost = (s: ShotSave): ShotSave => ({ ...s, busy: null });
