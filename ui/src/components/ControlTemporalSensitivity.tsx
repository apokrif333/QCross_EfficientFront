import { useState } from "react";
import type { Data, Layout } from "plotly.js";
import type {
  CombinedParameter,
  ControlTemporalDeltas,
  ControlTemporalHorizon,
  ControlTemporalSensitivity as Sensitivity,
} from "../types";
import Plot from "./Plot";

const parameterLabels: Record<CombinedParameter, string> = {
  trend_lookback: "Период SMA/Momentum, месяцев",
  tv_lookback: "Период TV, месяцев",
  tv_target: "Целевая downside volatility",
};
const parameterHover: Record<CombinedParameter, string> = {
  trend_lookback: "Период SMA/Momentum %{x} мес.",
  tv_lookback: "Период TV %{x} мес.",
  tv_target: "Целевая downside volatility %{x:.4~%}",
};
const metrics = [
  {
    key: "cagr_delta",
    title: "Разница CAGR",
    unit: " п. п.",
    description:
      "Годовая среднегеометрическая доходность управляемого портфеля минус доходность пассивного, в процентных пунктах.",
    positive: "CAGR управляемого портфеля выше",
    negative: "CAGR управляемого портфеля ниже",
  },
  {
    key: "volatility_reduction",
    title: "Относительное снижение волатильности",
    unit: "%",
    description:
      "На сколько процентов годовая волатильность управляемого портфеля ниже волатильности пассивного. Минус означает рост волатильности.",
    positive: "Волатильность управляемого портфеля ниже",
    negative: "Волатильность управляемого портфеля выше",
    unavailable:
      "Сравнение недоступно, например при нулевой волатильности пассивного портфеля.",
  },
  {
    key: "drawdown_reduction",
    title: "Относительное снижение максимальной просадки",
    unit: "%",
    description:
      "На сколько процентов максимальная просадка управляемого портфеля меньше просадки пассивного. Максимум капитала считается внутри интервала.",
    positive: "Максимальная просадка управляемого портфеля меньше",
    negative: "Максимальная просадка управляемого портфеля больше",
    unavailable:
      "Сравнение недоступно, например при нулевой просадке пассивного портфеля.",
  },
  {
    key: "sharpe_delta",
    title: "Разница Historical Sharpe",
    unit: "",
    description:
      "Исторический коэффициент Шарпа управляемого портфеля минус коэффициент Шарпа пассивного за тот же интервал.",
    positive: "Historical Sharpe управляемого портфеля выше",
    negative: "Historical Sharpe управляемого портфеля ниже",
  },
] satisfies {
  key: keyof ControlTemporalDeltas;
  title: string;
  unit: string;
  description: string;
  positive: string;
  negative: string;
  unavailable?: string;
}[];

export default function ControlTemporalSensitivity({
  sensitivity,
  side,
}: {
  sensitivity: Sensitivity;
  side: "net" | "gross";
}) {
  const [horizon, setHorizon] = useState<ControlTemporalHorizon>("10");
  const [rolling, setRolling] = useState(false);
  const [open, setOpen] = useState(false);
  const parameters = Object.keys(sensitivity.parameters) as CombinedParameter[];
  const [selected, setSelected] = useState(parameters[0]);
  const parameter = sensitivity.parameters[selected] ? selected : parameters[0];
  const group = sensitivity.parameters[parameter];
  if (!group) return null;
  const indices = sensitivity.windows[horizon]
    .map((_, i) => i)
    .filter((i) => rolling || i % Number(horizon) === 0);
  const labels = indices.map((i) => {
    const { start, end } = sensitivity.windows[horizon][i];
    return `${start} — ${end}`;
  });
  const x = group.values;
  const target = parameter === "tv_target";
  const layout: Partial<Layout> = {
    xaxis: {
      title: { text: parameterLabels[parameter] },
      tickformat: target ? ".4~%" : "d",
      tickmode: "array",
      tickvals:
        x.length > 12 ? x.filter((_, i) => i === 0 || (i + 1) % 3 === 0) : x,
    },
    yaxis: {
      type: "category",
      categoryorder: "array",
      categoryarray: labels,
      autorange: "reversed",
      automargin: true,
    },
  };
  return (
    <details
      className="subsection"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>Устойчивость во времени</summary>
      <div className="rolling-controls">
        <label>
          Горизонт оценки
          <select
            value={horizon}
            onChange={(event) =>
              setHorizon(event.target.value as ControlTemporalHorizon)
            }
          >
            <option value="5">5 лет</option>
            <option value="10">10 лет</option>
            <option value="20">20 лет</option>
          </select>
        </label>
        <label>
          Исторические интервалы
          <select
            value={rolling ? "rolling" : "disjoint"}
            onChange={(event) => setRolling(event.target.value === "rolling")}
          >
            <option value="disjoint">Непересекающиеся</option>
            <option value="rolling">Скользящие, шаг 12 месяцев</option>
          </select>
        </label>
        {parameters.length > 1 && (
          <label>
            Параметр для сравнения во времени
            <select
              value={parameter}
              onChange={(event) =>
                setSelected(event.target.value as CombinedParameter)
              }
            >
              {parameters.map((key) => (
                <option key={key} value={key}>
                  {parameterLabels[key]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="hint">
        Весь портфель ·{" "}
        {side === "net" ? "после комиссий и налогов" : "до комиссий и налогов"}.
        Зелёные значения показывают преимущество управляемого портфеля, красные
        — пассивного. Серые клетки N/A обозначают недоступную метрику.
      </p>
      {!labels.length && (
        <p className="hint">
          Для этого горизонта нет полного исторического интервала.
        </p>
      )}
      {open &&
        labels.length > 0 &&
        metrics.map(
          ({
            key,
            title,
            unit,
            description,
            positive,
            negative,
            unavailable,
          }) => {
            const z = indices.map((i) => group.horizons[horizon][i][side][key]);
            const max = z.reduce(
              (limit, row) =>
                row.reduce<number>(
                  (m, value) => Math.max(m, Math.abs(value ?? 0)),
                  limit,
                ),
              0,
            );
            const limit = max || 1;
            const hover = `<b>${title}</b><br>Интервал %{y}<br>${parameterHover[parameter]}`;
            const data: Data[] = [
              {
                type: "heatmap",
                x,
                y: labels,
                z,
                zmin: -limit,
                zmax: limit,
                colorscale: [
                  [0, "#a5454b"],
                  [0.5, "#f7f8f8"],
                  [1, "#247149"],
                ],
                colorbar: { ticksuffix: unit },
                hoverongaps: false,
                customdata: z.map((row) =>
                  row.map((value) =>
                    value == null
                      ? ""
                      : value > 0
                        ? positive
                        : value < 0
                          ? negative
                          : "Значения совпадают",
                  ),
                ),
                hovertemplate: `${hover}<br>Результат %{z:.2f}${unit}<br>%{customdata}<extra></extra>`,
              },
            ];
            if (z.some((row) => row.includes(null))) {
              data.push({
                type: "heatmap",
                x,
                y: labels,
                z: z.map((row) =>
                  row.map((value) => (value === null ? 1 : null)),
                ),
                colorscale: [
                  [0, "#dbe1e4"],
                  [1, "#dbe1e4"],
                ],
                showscale: false,
                texttemplate: "N/A",
                textfont: { size: 10 },
                hoverongaps: false,
                hovertemplate: `${hover}<br>Результат N/A<br>${unavailable ?? "Сравнение недоступно для этого интервала."}<extra></extra>`,
              });
            }
            return (
              <section className="subsection" key={key}>
                <h4>{title}</h4>
                <p className="hint">{description}</p>
                <Plot
                  title={title}
                  data={data}
                  height={Math.max(
                    260,
                    Math.min(1100, 120 + 26 * labels.length),
                  )}
                  layout={layout}
                />
              </section>
            );
          },
        )}
    </details>
  );
}
