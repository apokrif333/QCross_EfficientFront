import type {
  ApiRequest,
  Instrument,
  PortfolioControls as Config,
} from "../types";
import { useState } from "react";

export default function PortfolioControls({
  request,
  instruments,
  onChange,
  locked,
}: {
  request: ApiRequest;
  instruments: Instrument[];
  onChange: (r: ApiRequest) => void;
  locked: boolean;
}) {
  const c = request.portfolio_controls ?? { mode: "none", hedge_weights: {} };
  const tv = c.downside_vol ?? { target_annual: 0.09, lookback_months: 12 };
  const perAsset = tv.tv_mode === "per_asset";
  const weightedAssets = request.instrument_ids.filter(
    (id) => (request.user_weights?.[String(id)] ?? 0) > 0,
  );
  const [hedgeQuery, setHedgeQuery] = useState("");
  const hedgeMatch = instruments.find(
    (i) =>
      i.ticker.toLowerCase() === hedgeQuery.trim().toLowerCase() ||
      String(i.id) === hedgeQuery.trim(),
  );
  const hedgeId =
    hedgeQuery.trim().toUpperCase() === "BIL_REFERENCE"
      ? "BIL_REFERENCE"
      : hedgeMatch
        ? String(hedgeMatch.id)
        : null;
  const set = (next: Config) =>
    onChange({ ...request, portfolio_controls: next });
  const setTv = (settings: Partial<typeof tv>) =>
    set({ ...c, downside_vol: { ...tv, ...settings } });
  return (
    <section
      className="asset-builder portfolio-controls"
      aria-label="Управление портфелем"
    >
      <h2>Управление портфелем</h2>
      <fieldset disabled={locked}>
        <label>
          Режим
          <select
            value={c.mode}
            onChange={(e) =>
              set({
                ...c,
                mode: e.target.value as Config["mode"],
                trend: c.trend ?? { destination: "remaining", asset_rules: {} },
                downside_vol: c.downside_vol ?? {
                  target_annual: 0.09,
                  lookback_months: 12,
                },
              })
            }
          >
            <option value="none">Без управления</option>
            <option value="downside_vol">Target Downside Volatility</option>
            <option value="trend">SMA / Momentum по активам</option>
          </select>
        </label>
        {c.mode !== "none" && (
          <>
            {c.mode === "downside_vol" && (
              <>
                <label>
                  Режим TV
                  <select
                    value={tv.tv_mode ?? "portfolio"}
                    onChange={(e) => {
                      const tv_mode = e.target.value as typeof tv.tv_mode;
                      setTv({
                        tv_mode,
                        destination:
                          tv_mode === "portfolio" ? "hedge" : tv.destination,
                      });
                    }}
                  >
                    <option value="portfolio">Portfolio TV</option>
                    <option value="per_asset">Per-Asset TV</option>
                  </select>
                </label>
                <label>
                  Целевая downside volatility, %
                  <input
                    type="number"
                    min="0.01"
                    value={tv.target_annual * 100}
                    onChange={(e) =>
                      setTv({ target_annual: +e.target.value / 100 })
                    }
                  />
                </label>
                <label>
                  Период, месяцев
                  <input
                    type="number"
                    min="1"
                    max="24"
                    value={tv.lookback_months}
                    onChange={(e) =>
                      setTv({ lookback_months: +e.target.value })
                    }
                  />
                </label>
                <label>
                  Перераспределение капитала
                  <select
                    disabled={!perAsset}
                    value={perAsset ? (tv.destination ?? "hedge") : "hedge"}
                    onChange={(e) =>
                      setTv({
                        destination: e.target.value as typeof tv.destination,
                      })
                    }
                  >
                    <option value="hedge">Hedge Portfolio</option>
                    {perAsset && (
                      <option value="remaining">Remaining Assets</option>
                    )}
                  </select>
                </label>
                <p className="hint">
                  {perAsset
                    ? "Цель и период общие для всех активов. Remaining Assets добавляет капитал только к активам в пределах цели, а при их отсутствии использует хедж."
                    : "Расчётная доля исходного портфеля округляется до ближайших 10%. На границе округляем вверх: 85% → 90%. Смена ступени запускает ребалансировку."}
                  {" Хедж: доли должны составлять 100%."}
                </p>
              </>
            )}
            {c.mode === "trend" && c.trend && (
              <>
                <label>
                  Куда направлять исключённый капитал
                  <select
                    value={c.trend.destination}
                    onChange={(e) =>
                      set({
                        ...c,
                        trend: {
                          ...c.trend!,
                          destination: e.target.value as "remaining" | "hedge",
                        },
                      })
                    }
                  >
                    <option value="remaining">Оставшиеся активы</option>
                    <option value="hedge">Хедж-портфель</option>
                  </select>
                </label>
                {weightedAssets.map((id) => {
                  const key = String(id);
                  const rule = c.trend!.asset_rules[key] ?? {
                    indicator: "disabled",
                    lookback_months: 12,
                  };
                  return (
                    <div className="two" key={id}>
                      <label>
                        {instruments.find((i) => i.id === id)?.ticker ?? id}
                        <select
                          value={rule.indicator}
                          onChange={(e) =>
                            set({
                              ...c,
                              trend: {
                                ...c.trend!,
                                asset_rules: {
                                  ...c.trend!.asset_rules,
                                  [key]: {
                                    ...rule,
                                    indicator: e.target
                                      .value as typeof rule.indicator,
                                  },
                                },
                              },
                            })
                          }
                        >
                          <option value="disabled">Отключено</option>
                          <option value="sma">SMA</option>
                          <option value="momentum">Momentum</option>
                        </select>
                      </label>
                      <label>
                        Период, месяцев
                        <input
                          type="number"
                          min="1"
                          max="36"
                          value={rule.lookback_months}
                          disabled={rule.indicator === "disabled"}
                          onChange={(e) =>
                            set({
                              ...c,
                              trend: {
                                ...c.trend!,
                                asset_rules: {
                                  ...c.trend!.asset_rules,
                                  [key]: {
                                    ...rule,
                                    lookback_months: +e.target.value,
                                  },
                                },
                              },
                            })
                          }
                        />
                      </label>
                    </div>
                  );
                })}
                <p className="hint">
                  При отсутствии активных позиций весь капитал направляется в
                  заданный хедж. График чувствительности проверяет общий период
                  от 1 до 36 месяцев для активов с включённым SMA или Momentum.
                </p>
              </>
            )}
            <datalist id="hedge-instruments">
              <option value="BIL_REFERENCE">BIL · исторический USD</option>
              {instruments.map((i) => (
                <option key={i.id} value={i.ticker}>
                  {i.ticker} · {i.name}
                </option>
              ))}
            </datalist>
            {Object.entries(c.hedge_weights).map(([a, w]) => (
              <div className="two" key={a}>
                <span>
                  {instruments.find((i) => String(i.id) === a)?.ticker ?? a}
                </span>
                <input
                  aria-label={`Хедж ${a}, %`}
                  type="number"
                  min="0"
                  max="100"
                  value={w * 100}
                  onChange={(e) =>
                    set({
                      ...c,
                      hedge_weights: {
                        ...c.hedge_weights,
                        [a]: +e.target.value / 100,
                      },
                    })
                  }
                />
                <button
                  onClick={() => {
                    const weights = { ...c.hedge_weights };
                    delete weights[a];
                    set({ ...c, hedge_weights: weights });
                  }}
                >
                  Удалить
                </button>
              </div>
            ))}
            <label>
              Добавить инструмент хеджа
              <input
                list="hedge-instruments"
                placeholder="Тикер или ID · BIL_REFERENCE"
                value={hedgeQuery}
                onChange={(e) => setHedgeQuery(e.target.value)}
              />
            </label>
            <button
              disabled={!hedgeId}
              onClick={() => {
                if (hedgeId) {
                  set({
                    ...c,
                    hedge_weights: {
                      ...c.hedge_weights,
                      [hedgeId]: c.hedge_weights[hedgeId] ?? 0,
                    },
                  });
                  setHedgeQuery("");
                }
              }}
            >
              Добавить в хедж
            </button>
          </>
        )}
      </fieldset>
    </section>
  );
}
