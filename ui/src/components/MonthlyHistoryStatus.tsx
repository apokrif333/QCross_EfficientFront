import { useEffect, useState } from "react";
import {
  getHistoryRefresh,
  historyIsRefreshing,
  type MonthlyRefreshStatus,
  type RefreshPriority,
} from "../lib/api";

const labels: Record<MonthlyRefreshStatus["state"], string> = {
  idle: "Проверка ещё не выполнена",
  checking: "Проверяем базу",
  skipped: "Свежие месяцы проверяются с 5-го числа",
  current: "Данные актуальны",
  updating: "Загружаем данные",
  waiting: "Ожидаем публикации данных",
  failed: "Обновление прервано · доступные данные сохранены",
  disabled: "Автообновление отключено",
};
const reasons = {
  pending: "Ожидает проверки",
  unpublished: "Источник не предоставил данные",
  error: "Ошибка загрузки или проверки",
};
const timestamp = (value: string) => new Date(value).toLocaleString("ru-RU");

export const historyChanged = (
  used?: Record<string, string> | null,
  current?: Record<string, string>,
) =>
  !!current &&
  Object.keys(current).length > 0 &&
  Object.entries(used ?? {}).some(([key, version]) => current[key] !== version);

export function StaleHistoryNotice() {
  return (
    <p className="warning">
      Данные для этого результата обновились. Запустите расчёт заново.
    </p>
  );
}

export function useMonthlyHistory(tab: string, priority?: RefreshPriority) {
  const [status, setStatus] = useState<MonthlyRefreshStatus>();
  const priorityKey = priority ? JSON.stringify(priority) : "";
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read(trigger: boolean) {
      let delay = 10000;
      try {
        const next = await getHistoryRefresh(
          trigger,
          controller.signal,
          trigger && priorityKey ? JSON.parse(priorityKey) : undefined,
        );
        if (next.state in labels && !controller.signal.aborted) {
          setStatus(next);
          if (historyIsRefreshing(next)) delay = 1000;
        }
      } catch {
        // Demo and saved snapshots can be opened without the live API.
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => void read(false), delay);
      }
    }
    timer = setTimeout(() => void read(true), 120);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [tab, priorityKey]);
  return status;
}

export default function MonthlyHistoryStatus({
  status,
}: {
  status?: MonthlyRefreshStatus;
}) {
  if (!status || status.state === "disabled") return null;
  return (
    <details className="settings-panel data-refresh">
      <summary className="settings-panel-title">
        Исторические данные · {labels[status.state]}
        {status.latest_month && ` · ${status.latest_month}`}
        {status.missing_instruments > 0 &&
          ` · требуют обновления: ${status.missing_instruments}`}
        {status.state === "updating" &&
          status.total_pairs > 0 &&
          ` · ${status.processed_pairs}/${status.total_pairs} пар`}
      </summary>
      <div className="data-refresh-body">
        <div className="hint" role="status">
          Последний закрытый месяц в базе {status.latest_month ?? "—"} ·
          Проверяемый месяц {status.target_month ?? "—"}
          {` · Опубликованная инфляция по ${status.latest_published_inflation_month ?? "—"}`}
          {status.total_pairs > 0 && (
            <>
              {` · Проверено пар ${status.processed_pairs} из ${status.total_pairs} · Обновлено инструментов ${status.updated_instruments}`}
              {status.state === "updating" && (
                <progress
                  aria-label="Загрузка месячных доходностей"
                  value={status.processed_pairs}
                  max={status.total_pairs}
                />
              )}
            </>
          )}
        </div>
        <p className="hint">
          Последняя успешная проверка свежих месяцев{" "}
          {status.last_successful_check
            ? timestamp(status.last_successful_check)
            : "—"}
          {status.next_retry_at &&
            !historyIsRefreshing(status) &&
            ` · Повторная попытка при обращении после ${timestamp(status.next_retry_at)}`}
        </p>
        <p className="hint">
          Последняя успешная проверка начала истории{" "}
          {status.last_successful_extension_check
            ? timestamp(status.last_successful_extension_check)
            : "—"}
          {` · Инструментов с расширенной историей ${status.extended_instruments ?? 0} · Добавлено наблюдений ${status.historical_observations_added ?? 0}`}
        </p>
        {!!status.extensions?.length && (
          <div className="table-scroll data-refresh-missing">
            <table aria-label="Последнее расширение истории">
              <thead>
                <tr>
                  <th>Инструмент</th>
                  <th>Валюта</th>
                  <th>Прежнее начало</th>
                  <th>Новое начало</th>
                  <th>Добавлено месяцев</th>
                </tr>
              </thead>
              <tbody>
                {status.extensions.map((item) => (
                  <tr key={`${item.ticker}:${item.currency}`}>
                    <th scope="row">{item.ticker}</th>
                    <td>{item.currency}</td>
                    <td>{item.previous_start_date}</td>
                    <td>{item.new_start_date}</td>
                    <td>{item.added_observations}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!!status.missing.length && (
          <div className="table-scroll data-refresh-missing">
            <table aria-label="Месячные доходности, требующие обновления">
              <thead>
                <tr>
                  <th>Инструмент</th>
                  <th>Валюта</th>
                  <th>Нет данных с</th>
                  <th>Статус</th>
                </tr>
              </thead>
              <tbody>
                {status.missing.map((item) => (
                  <tr key={`${item.ticker}:${item.currency}`}>
                    <th scope="row">{item.ticker}</th>
                    <td>{item.currency}</td>
                    <td>{item.from_month}</td>
                    <td>{reasons[item.reason]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  );
}
