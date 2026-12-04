import { useMemo, useState } from "react";
import { percent } from "../lib/display";
import { drawdownGroups, pastReturnGroups } from "../lib/conditionalReturns";
import { trendHeatmap } from "../lib/statistics";
import { useTableSort } from "./useTableSort";

type Path = {
  id: string;
  name: string;
  months: string[];
  wealth: (number | null)[];
};

function Years({
  label,
  value,
  setValue,
}: {
  label: string;
  value: number;
  setValue: (n: number) => void;
}) {
  return (
    <label className="settings-field">
      {label}
      <select value={value} onChange={(e) => setValue(Number(e.target.value))}>
        {Array.from({ length: 30 }, (_, i) => (
          <option key={i + 1} value={i + 1}>
            {i + 1}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function ConditionalReturns({ paths }: { paths: Path[] }) {
  const [selected, setSelected] = useState(paths[0]?.id ?? "");
  const [drawYears, setDrawYears] = useState(10);
  const [pastYears, setPastYears] = useState(10);
  const [futureYears, setFutureYears] = useState(10);
  const path = paths.find((p) => p.id === selected) ?? paths[0];
  const drawGroups = useMemo(
    () => (path ? drawdownGroups(path.wealth, drawYears * 12) : []),
    [path?.wealth, drawYears],
  );
  const pastGroups = useMemo(
    () =>
      path
        ? pastReturnGroups(
            path.months,
            path.wealth,
            pastYears * 12,
            futureYears * 12,
          )
        : [],
    [path?.wealth, path?.months, pastYears, futureYears],
  );
  type Metric = "index" | "count" | "mean" | "median" | "p5" | "p95";
  const { rows: draw, header: drawHeader } = useTableSort(
    drawGroups,
    (row, key: Metric | "share") => row[key],
    { column: "index", direction: "ascending" },
  );
  const { rows: past, header: pastHeader } = useTableSort(
    pastGroups,
    (row, key: Metric) => row[key],
    { column: "index", direction: "ascending" },
  );
  const drawColors = {
    share: trendHeatmap(draw.map((g) => g.share)),
    mean: trendHeatmap(draw.map((g) => g.mean)),
    median: trendHeatmap(draw.map((g) => g.median)),
    p5: trendHeatmap(draw.map((g) => g.p5)),
    p95: trendHeatmap(draw.map((g) => g.p95)),
  };
  const pastColors = {
    mean: trendHeatmap(past.map((g) => g.mean)),
    median: trendHeatmap(past.map((g) => g.median)),
    p5: trendHeatmap(past.map((g) => g.p5)),
    p95: trendHeatmap(past.map((g) => g.p95)),
  };
  if (!path) return null;
  return (
    <section aria-label="Условная будущая доходность">
      <label className="settings-field">
        Исследуемый портфель
        <select value={path.id} onChange={(e) => setSelected(e.target.value)}>
          {paths.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <h3>Будущая доходность в зависимости от текущей просадки</h3>
      <Years
        label="Горизонт будущей доходности при просадке, лет"
        value={drawYears}
        setValue={setDrawYears}
      />
      <p className="hint">
        Границы интервалов: нижняя включена, верхняя исключена; 100% включены в
        последний интервал. Показаны месяцы с полной последующей историей.
      </p>
      {draw.length ? (
        <div className="table-scroll">
          <table aria-label="Будущая доходность и текущая просадка">
            <thead>
              <tr>
                {drawHeader("index", "Диапазон текущей просадки", {
                  firstDirection: "ascending",
                })}
                {drawHeader("count", "Количество наблюдений")}
                {drawHeader("share", "Доля наблюдений")}
                {drawHeader("mean", "Средняя будущая CAGR")}
                {drawHeader("median", "Медианная будущая CAGR")}
                {drawHeader("p5", "P5 будущей CAGR")}
                {drawHeader("p95", "P95 будущей CAGR")}
              </tr>
            </thead>
            <tbody>
              {draw.map((g, i) => (
                <tr key={g.index}>
                  <td>
                    {g.index * 5}–{(g.index + 1) * 5}%
                  </td>
                  <td>{g.count}</td>
                  <td style={{ backgroundColor: drawColors.share[i] }}>
                    {percent(g.share)}
                  </td>
                  <td style={{ backgroundColor: drawColors.mean[i] }}>
                    {percent(g.mean)}
                  </td>
                  <td style={{ backgroundColor: drawColors.median[i] }}>
                    {percent(g.median)}
                  </td>
                  <td style={{ backgroundColor: drawColors.p5[i] }}>
                    {percent(g.p5)}
                  </td>
                  <td style={{ backgroundColor: drawColors.p95[i] }}>
                    {percent(g.p95)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p role="status">Нет допустимых наблюдений для выбранного горизонта.</p>
      )}
      <h3>Будущая доходность в зависимости от прошлой доходности</h3>
      <div className="rolling-controls">
        <Years
          label="Период прошлой доходности, лет"
          value={pastYears}
          setValue={setPastYears}
        />
        <Years
          label="Период будущей доходности для квантилей, лет"
          value={futureYears}
          setValue={setFutureYears}
        />
      </div>
      <p className="hint">
        Группы формируются по прошлой CAGR; при равенстве — по дате. Если
        наблюдений меньше 20, пустые группы не показаны. Перцентили рассчитаны
        линейной интерполяцией.
      </p>
      {past.length ? (
        <div className="table-scroll">
          <table aria-label="Будущая и прошлая доходность">
            <thead>
              <tr>
                {pastHeader("index", "Квантильная группа", {
                  firstDirection: "ascending",
                })}
                <th>Диапазон прошлой CAGR</th>
                {pastHeader("count", "Количество наблюдений")}
                {pastHeader("mean", "Средняя будущая CAGR")}
                {pastHeader("median", "Медианная будущая CAGR")}
                {pastHeader("p5", "P5 будущей CAGR")}
                {pastHeader("p95", "P95 будущей CAGR")}
              </tr>
            </thead>
            <tbody>
              {past.map((g, i) => (
                <tr key={g.index}>
                  <td>
                    P{g.index * 5}–P{(g.index + 1) * 5}
                  </td>
                  <td>
                    {percent(g.min)} – {percent(g.max)}
                  </td>
                  <td>{g.count}</td>
                  <td style={{ backgroundColor: pastColors.mean[i] }}>
                    {percent(g.mean)}
                  </td>
                  <td style={{ backgroundColor: pastColors.median[i] }}>
                    {percent(g.median)}
                  </td>
                  <td style={{ backgroundColor: pastColors.p5[i] }}>
                    {percent(g.p5)}
                  </td>
                  <td style={{ backgroundColor: pastColors.p95[i] }}>
                    {percent(g.p95)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p role="status">Нет допустимых наблюдений для выбранных горизонтов.</p>
      )}
      <p className="hint">
        Результаты показывают историческую зависимость последующей доходности от
        текущей просадки или предшествующей доходности. Скользящие интервалы
        могут пересекаться, поэтому количество наблюдений не является
        количеством независимых статистических экспериментов. Историческая
        условная доходность не гарантирует аналогичных результатов в будущем.
      </p>
    </section>
  );
}
