import { useState, type ReactNode, type ThHTMLAttributes } from "react";

type Direction = "ascending" | "descending";
type SortValue = string | number | null | undefined;
type HeaderOptions = Pick<
  ThHTMLAttributes<HTMLTableCellElement>,
  "title" | "aria-label"
> & { firstDirection?: Direction };

const collator = new Intl.Collator("ru", {
  numeric: true,
  sensitivity: "base",
});

export function useTableSort<Row, Column extends string>(
  source: readonly Row[],
  value: (row: Row, column: Column) => SortValue,
  initial?: { column: Column; direction: Direction },
) {
  const [sort, setSort] = useState(initial);
  const rows = sort
    ? source
        .map((row) => ({ row, key: value(row, sort.column) }))
        .sort((a, b) => {
          const x = a.key;
          const y = b.key;
          const missingX =
            x == null || (typeof x === "number" && !Number.isFinite(x));
          const missingY =
            y == null || (typeof y === "number" && !Number.isFinite(y));
          if (missingX || missingY) return Number(missingX) - Number(missingY);
          const order =
            typeof x === "number" && typeof y === "number"
              ? x - y
              : collator.compare(String(x), String(y));
          return sort.direction === "ascending" ? order : -order;
        })
        .map(({ row }) => row)
    : source;

  function header(
    column: Column,
    label: ReactNode,
    options: HeaderOptions = {},
  ) {
    const {
      firstDirection = "descending",
      "aria-label": accessibleName,
      title,
    } = options;
    const direction = sort?.column === column ? sort.direction : undefined;
    return (
      <th
        key={column}
        scope="col"
        aria-label={accessibleName}
        aria-sort={direction}
      >
        <button
          type="button"
          className="table-sort"
          aria-label={accessibleName}
          title={title ?? "Изменить порядок сортировки"}
          onClick={() =>
            setSort({
              column,
              direction: direction
                ? direction === "ascending"
                  ? "descending"
                  : "ascending"
                : firstDirection,
            })
          }
        >
          {label}{" "}
          <span className="table-sort-indicator" aria-hidden="true">
            {direction === "ascending"
              ? "↑"
              : direction === "descending"
                ? "↓"
                : "↕"}
          </span>
        </button>
      </th>
    );
  }

  return { rows, header };
}
