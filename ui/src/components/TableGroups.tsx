import { useEffect, useRef, useState, type ReactNode } from "react";

export default function TableGroups<Row>({
  rows,
  label,
  minWidth,
  groupClassName = "",
  children,
}: {
  rows: readonly Row[];
  label: string;
  minWidth: number;
  groupClassName?: string;
  children: (
    rows: readonly Row[],
    label: string,
    firstRow: number,
  ) => ReactNode;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = grid.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(entry.contentRect.width),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const count = Math.max(
    1,
    Math.min(3, Math.ceil(rows.length / 8), Math.floor(width / minWidth)),
  );
  return (
    <div
      ref={grid}
      className="table-groups"
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {Array.from({ length: count }, (_, i) => {
        const firstRow = Math.ceil((i * rows.length) / count);
        return (
          <div className={`table-group ${groupClassName}`.trimEnd()} key={i}>
            {children(
              rows.slice(firstRow, Math.ceil(((i + 1) * rows.length) / count)),
              count === 1 ? label : `${label}, блок ${i + 1} из ${count}`,
              firstRow,
            )}
          </div>
        );
      })}
    </div>
  );
}
