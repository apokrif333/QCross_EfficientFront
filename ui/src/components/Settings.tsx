import type { ApiRequest, Instrument } from "../types";
import { METHODS } from "../types";
import { commonHistory } from "../lib/display";
import HelpField from "./HelpField";
import { CV_FOLDS, minimumBootstrapHistory, minimumCVHistory } from "../lib/cv";

export default function Settings({
  value,
  instruments,
  locked,
  onChange,
  onPreview,
  observations,
  portfolioCV = false,
  bootstrap = false,
  benchmarkId,
  onBenchmarkChange,
  benchmarkLocked,
}: {
  value: ApiRequest;
  instruments: Instrument[];
  locked: boolean;
  onChange: (v: ApiRequest) => void;
  onPreview: () => void;
  observations?: number;
  portfolioCV?: boolean;
  bootstrap?: boolean;
  benchmarkId?: number;
  onBenchmarkChange?: (id: number | undefined) => void;
  benchmarkLocked?: boolean;
}) {
  const selected = instruments.filter((i) =>
      value.instrument_ids.includes(i.id),
    ),
    period = commonHistory(selected);
  const groups = [
    ...new Set(
      value.instrument_ids.map((id) => value.asset_groups?.[String(id)] ?? 1),
    ),
  ].sort();
  const legacy = Object.fromEntries(
    Object.entries(value.group_constraints).filter(
      ([key]) => !/^Group [1-5]$/.test(key),
    ),
  );
  const set = <K extends keyof ApiRequest>(key: K, v: ApiRequest[K]) =>
    onChange({ ...value, [key]: v });
  return (
    <div className="settings">
      <fieldset disabled={locked}>
        <h2 className="settings-subheading">Групповые ограничения</h2>
        <div className="group-limits">
          <div className="bounds heading">
            <span>Группа</span>
            <span>Min %</span>
            <span>Max %</span>
          </div>
          {groups.map((g) => {
            const name = `Group ${g}`,
              b = value.group_constraints[name] ?? { min: 0, max: 1 };
            return (
              <div className="bounds" key={g}>
                <span>Группа {g}</span>
                {(["min", "max"] as const).map((k) => (
                  <input
                    key={k}
                    aria-label={`Группа ${g} ${k === "min" ? "минимум" : "максимум"} %`}
                    type="number"
                    min="0"
                    max="100"
                    step="any"
                    value={b[k] * 100}
                    onChange={(e) =>
                      set("group_constraints", {
                        ...value.group_constraints,
                        [name]: { ...b, [k]: +e.target.value / 100 },
                      })
                    }
                  />
                ))}
              </div>
            );
          })}
        </div>
        {!!Object.keys(legacy).length && (
          <details>
            <summary>Ограничения сохранённого сценария</summary>
            {Object.entries(legacy).map(([name, b]) => (
              <p className="hint" key={name}>
                {name}: {b.min * 100}–{b.max * 100}%
              </p>
            ))}
          </details>
        )}
        <p className="period">
          Общая исходная история:
          <b>
            {period ? `${period.start} — ${period.end}` : "нет пересечения"}
          </b>
        </p>
        <div className="two">
          <HelpField
            label="Начало"
            help="Первый месяц расчёта. Пустое поле использует начало общей истории выбранных активов."
          >
            <input
              type="date"
              value={value.start_date ?? ""}
              onChange={(e) => set("start_date", e.target.value || null)}
            />
          </HelpField>
          <HelpField
            label="Конец"
            help="Последний месяц расчёта. Пустое поле использует конец общей истории выбранных активов."
          >
            <input
              type="date"
              value={value.end_date ?? ""}
              onChange={(e) => set("end_date", e.target.value || null)}
            />
          </HelpField>
        </div>
        <button className="secondary full" type="button" onClick={onPreview}>
          Проверить период и пропуски
        </button>
        {onBenchmarkChange && (
          <HelpField
            label="Benchmark"
            help="Эталон Buy & Hold для исторического сравнения во Frontier."
          >
            <select
              value={benchmarkId ?? ""}
              disabled={benchmarkLocked}
              onChange={(e) =>
                onBenchmarkChange(
                  e.target.value ? Number(e.target.value) : undefined,
                )
              }
            >
              <option value="">Без Benchmark</option>
              {benchmarkId !== undefined &&
                !instruments.some((i) => i.id === benchmarkId) && (
                  <option value={benchmarkId}>Инструмент {benchmarkId}</option>
                )}
              {instruments.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.ticker}
                  {i.name && ` · ${i.name}`}
                </option>
              ))}
            </select>
          </HelpField>
        )}
        <HelpField
          label="Метод ковариации"
          help="Способ оценки риска и совместных изменений активов. Используется в Frontier, Cross-validation, Bootstrap и Resampled Frontier."
        >
          <select
            value={value.covariance_method}
            onChange={(e) =>
              set(
                "covariance_method",
                e.target.value as ApiRequest["covariance_method"],
              )
            }
          >
            {METHODS.map((m) => (
              <option value={m.value} key={m.value}>
                {m.name}
              </option>
            ))}
          </select>
        </HelpField>
        {value.covariance_method === "cv_linear" && bootstrap && (
          <p className="hint">
            Цель и интенсивность shrinkage выбираются внутри синтетического
            Train каждого Fold.
          </p>
        )}
        {value.covariance_method === "cv_linear" && (
          <HelpField
            label={
              bootstrap
                ? "Цель shrinkage для Resampled Frontier"
                : "Цель shrinkage"
            }
            help="Матрица, к которой приближается выборочная ковариация. Scaled identity использует общую среднюю дисперсию; Diagonal сохраняет отдельные дисперсии активов. Интенсивность выбирается по проверочным данным."
          >
            <select
              value={value.shrinkage_target}
              onChange={(e) =>
                set(
                  "shrinkage_target",
                  e.target.value as ApiRequest["shrinkage_target"],
                )
              }
            >
              <option value="identity">Scaled identity</option>
              <option value="diagonal">Diagonal · variances preserved</option>
            </select>
          </HelpField>
        )}
        <div className="settings-field">
          <label>База доходности</label>
          <div className="segmented" role="group" aria-label="База доходности">
            {(["nominal", "real"] as const).map((basis) => (
              <button
                type="button"
                key={basis}
                className={
                  (value.return_basis ?? "nominal") === basis ? "active" : ""
                }
                aria-pressed={(value.return_basis ?? "nominal") === basis}
                onClick={() => set("return_basis", basis)}
              >
                {basis === "nominal" ? "До инфляции" : "После инфляции"}
              </button>
            ))}
            <span
              tabIndex={0}
              title="Инфляция США восстановлена из LazyPortfolioETF BIL. До 1913 года — исторические оценки; 1913–1947 — CPI без сезонной корректировки, с 1948 — с корректировкой. Неопубликованные месяцы временно принимаются за 0%."
              aria-label="Методология инфляции"
            >
              ⓘ
            </span>
          </div>
        </div>
        <label>
          Безрисковая доходность
          <select
            value={value.risk_free_source ?? "fixed_annual"}
            onChange={(e) =>
              set(
                "risk_free_source",
                e.target.value as ApiRequest["risk_free_source"],
              )
            }
          >
            <option value="historical_bil">Историческая BIL</option>
            <option value="fixed_annual">Фиксированная ставка</option>
          </select>
        </label>
        <HelpField
          label="Комиссия от суммы сделки, %"
          help="Комиссия за каждую покупку и продажу, включая первоначальные покупки. Исторические портфели по умолчанию восстанавливают веса каждые 12 месяцев от начала выборки."
        >
          <input
            type="number"
            min="0"
            max="99.99"
            step="any"
            value={(value.transaction_fee_rate ?? 0) * 100}
            onChange={(e) => set("transaction_fee_rate", +e.target.value / 100)}
          />
        </HelpField>
        <HelpField
          label="Налог на прирост капитала, %"
          help="Налог начисляется на положительный совокупный реализованный результат за календарный или синтетический налоговый год. Прибыли и убытки внутри года сальдируются. Себестоимость рассчитывается методом средней цены приобретения с учётом комиссий покупки. Комиссии продажи уменьшают выручку. Налог уплачивается из капитала портфеля. Перенос убытков между годами не предусмотрен."
        >
          <input
            type="number"
            min="0"
            max="100"
            step="any"
            value={(value.capital_gains_tax_rate ?? 0) * 100}
            onChange={(e) =>
              set("capital_gains_tax_rate", +e.target.value / 100)
            }
          />
        </HelpField>
        <div className="two">
          {(value.risk_free_source ?? "fixed_annual") === "fixed_annual" && (
            <HelpField
              label="Безрисковая ставка, %"
              help="Постоянная годовая ставка для Sharpe: вычитается из арифметической ожидаемой доходности. Это заданное значение, а не исторический ряд ставок."
            >
              <input
                type="number"
                min="-100"
                max="100"
                step="any"
                value={value.risk_free_rate * 100}
                onChange={(e) => set("risk_free_rate", +e.target.value / 100)}
              />
            </HelpField>
          )}
          <HelpField
            label="Точки Frontier"
            help="Число оптимизированных портфелей вдоль кривой от GMV до максимальной достижимой ожидаемой доходности. По умолчанию 51 точка."
          >
            <input
              type="number"
              min="2"
              max="201"
              value={value.frontier_points}
              onChange={(e) => set("frontier_points", +e.target.value)}
            />
          </HelpField>
        </div>
        <HelpField
          label="Цель оптимизации"
          help="Цель для CV и Bootstrap. Frontier также рассчитывает GMV, Max Sharpe и кривую минимальной дисперсии."
        >
          <select
            value={value.objective}
            onChange={(e) =>
              onChange({
                ...value,
                objective: e.target.value as ApiRequest["objective"],
                bootstrap_objectives: [
                  "target_return",
                  "max_return_at_user_risk",
                ].includes(e.target.value)
                  ? [e.target.value as ApiRequest["objective"]]
                  : ["gmv", "max_sharpe"],
                target_return:
                  e.target.value === "target_return"
                    ? (value.target_return ?? 0.08)
                    : null,
              })
            }
          >
            <option value="gmv">GMV · minimum variance</option>
            <option value="max_sharpe">Maximum Sharpe</option>
            <option value="target_return">Target expected return</option>
            <option value="max_return_at_user_risk">
              Мой портфель — максимум доходности при моём риске
            </option>
          </select>
        </HelpField>
        {value.objective === "target_return" && (
          <HelpField
            label="Целевая арифметическая доходность, %"
            help="Минимальная ожидаемая годовая арифметическая доходность в выбранном режиме до/после инфляции. В Bootstrap достижимость проверяется отдельно для каждой выборки. Это не CAGR."
          >
            <input
              type="number"
              value={
                value.target_return == null ? "" : value.target_return * 100
              }
              onChange={(e) =>
                set(
                  "target_return",
                  e.target.value === "" ? null : +e.target.value / 100,
                )
              }
            />
          </HelpField>
        )}
        <label>
          Число CV-фолдов
          <select
            value={value.cv_folds}
            onChange={(e) => {
              const folds = Number(e.target.value);
              if (CV_FOLDS.includes(folds)) set("cv_folds", folds);
            }}
          >
            {CV_FOLDS.map((k) => {
              const required = bootstrap
                ? minimumBootstrapHistory(
                    k,
                    value.covariance_method === "cv_linear",
                  )
                : minimumCVHistory(k, !portfolioCV);
              const relevant =
                bootstrap ||
                portfolioCV ||
                value.covariance_method === "cv_linear";
              return (
                <option
                  key={k}
                  value={k}
                  disabled={
                    relevant &&
                    observations !== undefined &&
                    observations < required
                  }
                >
                  {k}
                </option>
              );
            })}
          </select>
        </label>
        <details className="settings-disclosure" open>
          <summary>Stationary Bootstrap</summary>
          <div className="two">
            <HelpField
              label="Повторений"
              help="По умолчанию 500 генераций. Каждая включает все CV-фолды и одну объединённую Validation. У Resampled Frontier отдельная методология."
            >
              <input
                type="number"
                min="1"
                max="2000"
                value={value.bootstrap_iterations}
                onChange={(e) => set("bootstrap_iterations", +e.target.value)}
              />
            </HelpField>
            <HelpField
              label="Длина блока, мес."
              help="Ожидаемая длина блока Stationary Bootstrap от 1 до 24 месяцев. Вероятность начать новый блок равна 1 / длина блока. Все активы пересэмплируются совместно."
            >
              <input
                type="number"
                min="1"
                max="24"
                step="any"
                value={value.expected_block_length}
                onChange={(e) => set("expected_block_length", +e.target.value)}
              />
            </HelpField>
          </div>
          <HelpField
            label="Random seed"
            help="Начальное значение генератора случайных чисел. Одинаковые данные, настройки и seed дают воспроизводимые bootstrap выборки."
          >
            <input
              type="number"
              min="0"
              max="4294967295"
              value={value.random_seed}
              onChange={(e) => set("random_seed", +e.target.value)}
            />
          </HelpField>
        </details>
      </fieldset>
    </div>
  );
}
