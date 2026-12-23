// W ⛓ H in the right panel: the chain between the width and height fields (Photoshop · Illustrator · PowerPoint).
// One switch for the whole panel, kept between sessions (uiStore.aspectLock); pressed = the other side follows.

import { useT } from "../../i18n";
import { NumField, SizeRow } from "./controls";
import { nodeLive } from "./ops";
import { useUI } from "./uiStore";

/** the chain's state and its toggle */
export function useAspectLock(): [boolean, () => void] {
  const on = useUI((s) => s.aspectLock);
  return [on, () => useUI.getState().set({ aspectLock: !useUI.getState().aspectLock })];
}

/** the other side for a new value of one side, the ratio of the old pair kept */
export function keepRatio(v: number, from: number, other: number, min = 1, max = Infinity, step = 0.1) {
  const r = from > 0 ? other / from : 1;
  return Math.min(max, Math.max(min, Math.round((v * r) / step) * step));
}

/** W ⛓ H of a node's own box (an image frame, a video). */
export function BoxSizeRow({ node, label, min = 1, ids }: { node: { width: number; height: number }; label: string; min?: number; ids?: string[] }) {
  const [lock, toggleLock] = useAspectLock();
  const t = useT();
  const side = (key: "width" | "height") =>
    nodeLive<number>(
      label,
      (x, v) => {
        const other = key === "width" ? "height" : "width";
        if (lock) x[other] = keepRatio(v, x[key], x[other], min);
        x[key] = v;
      },
      ids,
    );
  return (
    <SizeRow
      on={lock}
      onToggle={toggleLock}
      w={<NumField label="W" tip={t("dock.width")} value={node.width} min={min} precision={1} unit="px" width={0} live={side("width")} />}
      h={<NumField label="H" tip={t("dock.height")} value={node.height} min={min} precision={1} unit="px" width={0} live={side("height")} />}
    />
  );
}
