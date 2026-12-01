// Opening a file: a card in the middle of the work area (책임자 결정 2026-11-29 — the open's progress large, in the
// middle, not in the status bar): the file's name, the step its reader is on ("시트 읽는 중 3/5"), the share done, a wide
// bar (a moving one when the steps are not known) and Cancel, over the work area dimmed a little so it is plain that a
// file is opening. Other long work (export, background removal…) stays in the status bar (ProgressIndicator.tsx).
// Shown by delay like the status bar's: nothing for 0.3 s, so a short open never flickers; opacity and transform only,
// so the compositor keeps it showing and the bar moving while a reader holds the main thread (.open-veil animations).

import { useT } from "../../i18n";
import { currentCenterTask, stepOf, useProgress } from "../progress";
import { ProgressBar } from "./ProgressIndicator";

export function OpenProgressCard() {
  const task = useProgress((s) => currentCenterTask(s.tasks));
  const t = useT();
  if (!task) return null;
  const pct = task.fraction == null ? null : Math.round(task.fraction * 100);
  const title = task.title ?? "";
  const step = stepOf(task, title ? t("progress.open", { name: title }) : null, t("progress.open.generic"));
  return (
    <div key={task.id} className="open-veil" data-open-progress="">
      <div className="open-card" role="status" aria-live="polite" aria-busy="true">
        <div className="open-card-head">
          <span className="open-card-name" title={title}>
            {title || step}
          </span>
          {pct != null && <b className="open-card-pct">{pct}%</b>}
        </div>
        {title && <div className="open-card-step">{step}</div>}
        <ProgressBar fraction={task.fraction} className="open-card-bar" />
        {task.cancel && (
          <div className="open-card-foot">
            <button type="button" className="btn btn-ghost open-card-cancel" onClick={task.cancel}>
              {t("progress.cancel")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
