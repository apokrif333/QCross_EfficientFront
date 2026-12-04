import type {
  ApiRequest,
  Instrument,
  PortfolioControls as Config,
} from "../types";
import { useState } from "react";

const defaultCombinedRule = {
  indicator: "momentum",
  lookback_months: 10,
} as const;
const defaultCombinedTv = {
  tv_mode: "per_asset",
  target_annual: 0.1,
  lookback_months: 3,
} as const;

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
  const combined = c.mode === "trend_tv";
  const satellitePercent = Math.round((c.satellite_share ?? 1) * 100);
  const trend: NonNullable<Config["trend"]> = c.trend ?? {
    destination: combined ? "hedge" : "remaining",
    asset_rules: {},
  };
  const tv: NonNullable<Config["downside_vol"]> =
    c.downside_vol ??
    (combined
      ? defaultCombinedTv
      : { target_annual: 0.09, lookback_months: 12 });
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
  const setTv = (settings: Partial<NonNullable<Config["downside_vol"]>>) =>
    set({ ...c, downside_vol: { ...tv, ...settings } });
  const setTrend = (settings: Partial<typeof trend>) =>
    set({ ...c, trend: { ...trend, ...settings } });
  return (
    <section
      className="asset-builder settings-panel portfolio-controls"
      aria-labelledby="satellite-heading"
    >
      <h2 id="satellite-heading" className="settings-panel-title">
        Управление портфелем (Satellite)
      </h2>
      <fieldset disabled={locked}>
        <div className="settings-grid satellite-overview">
          <label>
            Режим
            <select
              value={c.mode}
              onChange={(e) => {
                const mode = e.target.value as Config["mode"];
                const satellite_share =
                  c.mode === "none" ? 0.5 : (c.satellite_share ?? 1);
                set(
                  mode === "trend_tv"
                    ? {
                        ...c,
                        mode,
                        satellite_share,
                        trading_threshold: 0.1,
                        trend: { destination: "hedge", asset_rules: {} },
                        downside_vol: defaultCombinedTv,
                      }
                    : {
                        ...c,
                        mode,
                        satellite_share,
                        trading_threshold: undefined,
                        trend: c.trend ?? {
                          destination: "remaining",
                          asset_rules: {},
                        },
                        downside_vol: c.downside_vol ?? {
                          target_annual: 0.09,
                          lookback_months: 12,
                        },
                      },
                );
              }}
            >
              <option value="none">Без управления</option>
              <option value="downside_vol">Target Downside Volatility</option>
              <option value="trend">SMA / Momentum по активам</option>
              <option value="trend_tv">Trend Following + TV</option>
            </select>
          </label>
          {c.mode !== "none" && (
            <div className="satellite-share">
              <label htmlFor="satellite-share">
                Доля портфеля под активным управлением (Satellite)
              </label>
              <input
                id="satellite-share"
                type="range"
                min={0}
                max={100}
                step={5}
                value={satellitePercent}
                aria-valuetext={`${satellitePercent}%`}
                onChange={(e) =>
                  set({ ...c, satellite_share: e.target.valueAsNumber / 100 })
                }
              />
              <span aria-hidden="true">{satellitePercent}%</span>
            </div>
          )}
        </div>
        {c.mode !== "none" && (
          <>
            {(c.mode === "downside_vol" || combined) && (
              <>
                <div className="settings-grid satellite-options">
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
                    {combined ? "Период TV, месяцев" : "Период, месяцев"}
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
                      disabled={!combined && !perAsset}
                      value={
                        combined
                          ? trend.destination
                          : perAsset
                            ? (tv.destination ?? "hedge")
                            : "hedge"
                      }
                      onChange={(e) =>
                        combined
                          ? setTrend({
                              destination: e.target
                                .value as typeof trend.destination,
                            })
                          : setTv({
                              destination: e.target
                                .value as typeof tv.destination,
                            })
                      }
                    >
                      <option value="hedge">Hedge Portfolio</option>
                      {(perAsset || combined) && (
                        <option value="remaining">Remaining Assets</option>
                      )}
                    </select>
                  </label>
                </div>
                <p className="hint">
                  {combined
                    ? perAsset
                      ? "Торговая засечка TV — 10 п. п. коэффициента экспозиции. Смена сигнала SMA/Momentum применяется сразу."
                      : "Portfolio TV округляет экспозицию рискованной части с шагом 10 п. п. Смена сигнала SMA/Momentum применяется сразу."
                    : perAsset
                      ? "Торговая засечка — 10 п. п. от последнего принятого коэффициента экспозиции. Remaining Assets распределяет капитал между активами с полной допущенной экспозицией, а при их отсутствии использует хедж."
                      : "Расчётная доля исходного портфеля округляется до ближайших 10%. На границе округляем вверх: 85% → 90%. Смена ступени запускает ребалансировку."}
                  {" Хедж: доли должны составлять 100%."}
                </p>
              </>
            )}
            {(c.mode === "trend" || combined) && (
              <>
                {!combined && (
                  <label className="satellite-destination">
                    Куда направлять исключённый капитал
                    <select
                      value={trend.destination}
                      onChange={(e) =>
                        setTrend({
                          destination: e.target
                            .value as typeof trend.destination,
                        })
                      }
                    >
                      <option value="remaining">Оставшиеся активы</option>
                      <option value="hedge">Хедж-портфель</option>
                    </select>
                  </label>
                )}
                <div className="settings-grid satellite-rules">
                  {weightedAssets.map((id) => {
                    const key = String(id);
                    const rule =
                      trend.asset_rules[key] ??
                      (combined
                        ? defaultCombinedRule
                        : {
                            indicator: "disabled",
                            lookback_months: 12,
                          });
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
                                  ...trend,
                                  asset_rules: {
                                    ...trend.asset_rules,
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
                                  ...trend,
                                  asset_rules: {
                                    ...trend.asset_rules,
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
                </div>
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
            <div className="settings-grid satellite-hedges">
              {Object.entries(c.hedge_weights).map(([a, w]) => (
                <div className="hedge-row" key={a}>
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
                    type="button"
                    className="text-button"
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
            </div>
            <div className="rolling-controls satellite-actions">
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
                type="button"
                className="secondary"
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
            </div>
          </>
        )}
      </fieldset>
    </section>
  );
}
