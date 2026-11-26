//! 设置 · 用量：在会话 SQLite 派生索引里聚合用量、按本地自然日/时段分桶、分页读取明细。

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, params};
use serde_json::Value;

use crate::session_index::{SessionIndex, parse_iso_millis};

const DAY_MS: i64 = 86_400_000;
const HOUR_MS: i64 = 3_600_000;
const MAX_TZ_OFFSET_MINUTES: i64 = 14 * 60;
const HEATMAP_PAGE_WEEKS: i64 = 26;
const CALLS_PAGE_SIZE: i64 = 20;
const BREAKDOWN_PALETTE: [&str; 8] = [
    "#FF6B35", "#38BDF8", "#A78BFA", "#34D399", "#FBBF24", "#F472B6", "#60A5FA", "#FB923C",
];
const DAY_ROW_LABELS: [&str; 7] = ["一", "", "三", "", "五", "", "日"];
const SLOT4H_ROW_LABELS: [&str; 6] = ["00–04", "04–08", "08–12", "12–16", "16–20", "20–24"];
const SHORT_MONTHS: [&str; 12] = [
    "1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UsageRange {
    Week,
    Month,
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum UsageHeatmapGranularity {
    Hour,
    Slot4h,
    Day,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageHeatmapQuery {
    range: UsageRange,
    tz_offset_minutes: i64,
    page: u32,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageCallsQuery {
    range: UsageRange,
    tz_offset_minutes: i64,
    page: u32,
    date: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageCost {
    pub(crate) amount: f64,
    pub(crate) currency: String,
    pub(crate) estimated: bool,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageSessionRef {
    path: String,
    id: String,
    workspace: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageCall {
    id: String,
    timestamp: i64,
    model: String,
    input: Option<i64>,
    output: Option<i64>,
    total: Option<i64>,
    tokens_per_second: Option<f64>,
    cache_rate: Option<f64>,
    cost: Option<UsageCost>,
    status: String,
    /// 调用所属的会话；子 Agent 的调用指向它的主会话，主会话已不在索引中时缺省
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<UsageSessionRef>,
    /// 子 Agent 的调用（ADR 0025）
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subagent: bool,
}

#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageCallsPage {
    calls: Vec<UsageCall>,
    page: i64,
    total: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageBreakdownItem {
    id: String,
    name: String,
    color: &'static str,
    value: i64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageHeatmapCell {
    date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    slot_label: Option<String>,
    total: i64,
    level: u8,
    is_peak: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    outside_range: bool,
    breakdown: Vec<UsageBreakdownItem>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageHeatmapColumnLabel {
    col: usize,
    label: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageOverviewPrevious {
    calls: i64,
    total_tokens: Option<i64>,
    cache_rate: Option<f64>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageOverview {
    calls: i64,
    successful_calls: i64,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    total_tokens: Option<i64>,
    cache_rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_read_tokens: Option<i64>,
    costs: Vec<UsageCost>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous: Option<UsageOverviewPrevious>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageHeatmapData {
    range: UsageRange,
    granularity: UsageHeatmapGranularity,
    start_date: String,
    end_date: String,
    page: i64,
    page_count: i64,
    columns: i64,
    rows: i64,
    weeks: i64,
    row_labels: Vec<String>,
    column_labels: Vec<UsageHeatmapColumnLabel>,
    max_value: i64,
    total: i64,
    cells: Vec<UsageHeatmapCell>,
    overview: UsageOverview,
}

struct Period {
    start_day: i64,
    today: i64,
    now_hour: i64,
    tz_offset_ms: i64,
    end_ms: i64,
}

impl Period {
    fn for_range(
        conn: &Connection,
        range: UsageRange,
        tz_offset_minutes: i64,
        now_ms: i64,
    ) -> rusqlite::Result<Self> {
        let tz_offset_ms =
            tz_offset_minutes.clamp(-MAX_TZ_OFFSET_MINUTES, MAX_TZ_OFFSET_MINUTES) * 60_000;
        let local_ms = now_ms + tz_offset_ms;
        let today = local_ms.div_euclid(DAY_MS);
        let now_hour = local_ms.rem_euclid(DAY_MS) / HOUR_MS;
        let start_day = match range {
            UsageRange::Week => today - 6,
            UsageRange::Month => today - 29,
            UsageRange::All => {
                let min_start = monday(today) - (HEATMAP_PAGE_WEEKS - 1) * 7;
                let earliest: Option<i64> = conn.query_row(
                    "SELECT MIN(timestamp) FROM usage_events WHERE timestamp <= ?1",
                    [now_ms],
                    |row| row.get(0),
                )?;
                earliest.map_or(min_start, |ts| {
                    ((ts + tz_offset_ms).div_euclid(DAY_MS)).min(min_start)
                })
            }
        };
        Ok(Self {
            start_day,
            today,
            now_hour,
            tz_offset_ms,
            end_ms: now_ms + 1,
        })
    }

    fn midnight(&self, day: i64) -> i64 {
        day * DAY_MS - self.tz_offset_ms
    }

    fn bounds(&self, date: Option<&str>) -> Option<(i64, i64)> {
        let Some(date) = date else {
            return Some((self.midnight(self.start_day), self.end_ms));
        };
        if date.len() != 10 {
            return None;
        }
        let day = parse_iso_millis(&format!("{date}T00:00:00.000Z"))?.div_euclid(DAY_MS);
        if !(self.start_day..=self.today).contains(&day) || date != format_iso_date(day) {
            return None;
        }
        Some((self.midnight(day), self.midnight(day + 1).min(self.end_ms)))
    }
}

pub(crate) fn query_heatmap(
    index: &SessionIndex,
    query: &UsageHeatmapQuery,
) -> Result<UsageHeatmapData, String> {
    query_heatmap_at(index, query, current_unix_ms())
}

fn query_heatmap_at(
    index: &SessionIndex,
    query: &UsageHeatmapQuery,
    now_ms: i64,
) -> Result<UsageHeatmapData, String> {
    index
        .with_connection(|conn| {
            let period = Period::for_range(conn, query.range, query.tz_offset_minutes, now_ms)?;
            let mut summary = overview(conn, period.midnight(period.start_day), period.end_ms)?;
            summary.previous = match query.range {
                UsageRange::Week => previous_overview(
                    conn,
                    period.midnight(period.start_day - 7),
                    period.midnight(period.start_day),
                )?,
                UsageRange::Month => previous_overview(
                    conn,
                    period.midnight(period.start_day - 30),
                    period.midnight(period.start_day),
                )?,
                UsageRange::All => None,
            };
            match query.range {
                UsageRange::Week => build_week_hourly_heatmap(conn, &period, summary),
                UsageRange::Month => build_month_slot4h_heatmap(conn, &period, summary),
                UsageRange::All => build_all_daily_heatmap(conn, &period, query.page, summary),
            }
        })
        .map_err(|e| e.to_string())
}

/// 一周：24 列（00–23 时）× 7 行（近 7 天）= 168 格。
fn build_week_hourly_heatmap(
    conn: &Connection,
    period: &Period,
    summary: UsageOverview,
) -> rusqlite::Result<UsageHeatmapData> {
    let mut bucket_models = HashMap::<(String, i64), Vec<UsageBreakdownItem>>::new();
    let mut stmt = conn.prepare_cached(
        "SELECT date((timestamp + ?1) / 1000, 'unixepoch') AS day_iso,
                CAST(strftime('%H', (timestamp + ?1) / 1000, 'unixepoch') AS INTEGER) AS hour_num,
                model,
                COUNT(*)
         FROM usage_events
         WHERE timestamp >= ?2 AND timestamp < ?3 AND turns > 0
         GROUP BY day_iso, hour_num, model
         ORDER BY day_iso, hour_num, COUNT(*) DESC, model",
    )?;
    let mut rows = stmt.query(params![
        period.tz_offset_ms,
        period.midnight(period.start_day),
        period.end_ms,
    ])?;
    while let Some(row) = rows.next()? {
        let day: String = row.get(0)?;
        let hour: i64 = row.get(1)?;
        let model: String = row.get(2)?;
        bucket_models
            .entry((day, hour))
            .or_default()
            .push(UsageBreakdownItem {
                color: palette_color(&model),
                id: model.clone(),
                name: model,
                value: row.get(3)?,
            });
    }

    let days: Vec<i64> = (period.start_day..=period.today).collect();
    let row_labels = days.iter().map(|&d| format_short_date(d)).collect();
    let column_labels = [0usize, 4, 8, 12, 16, 20, 23]
        .into_iter()
        .map(|col| UsageHeatmapColumnLabel {
            col,
            label: format!("{col:02}时"),
        })
        .collect();

    let mut max_value = 0;
    let mut total = 0;
    let mut cells = Vec::with_capacity(24 * 7);
    for col in 0..24i64 {
        let slot_label = format!("{col:02}:00–{:02}:00", col + 1);
        for &day in &days {
            let date = format_iso_date(day);
            let outside_range = day == period.today && col > period.now_hour;
            let breakdown = if outside_range {
                Vec::new()
            } else {
                bucket_models
                    .remove(&(date.clone(), col))
                    .unwrap_or_default()
            };
            let count: i64 = breakdown.iter().map(|item| item.value).sum();
            max_value = max_value.max(count);
            total += count;
            cells.push(UsageHeatmapCell {
                date,
                slot_label: Some(slot_label.clone()),
                total: count,
                level: 0,
                is_peak: false,
                outside_range,
                breakdown,
            });
        }
    }
    finalize_levels(&mut cells, max_value);

    Ok(UsageHeatmapData {
        range: UsageRange::Week,
        granularity: UsageHeatmapGranularity::Hour,
        start_date: format_iso_date(period.start_day),
        end_date: format_iso_date(period.today),
        page: 0,
        page_count: 1,
        columns: 24,
        rows: 7,
        weeks: 1,
        row_labels,
        column_labels,
        max_value,
        total,
        cells,
        overview: summary,
    })
}

/// 一个月：30 列（近 30 天）× 6 行（每 4 小时一档）= 180 格。
fn build_month_slot4h_heatmap(
    conn: &Connection,
    period: &Period,
    summary: UsageOverview,
) -> rusqlite::Result<UsageHeatmapData> {
    let mut bucket_models = HashMap::<(String, i64), Vec<UsageBreakdownItem>>::new();
    let mut stmt = conn.prepare_cached(
        "SELECT date((timestamp + ?1) / 1000, 'unixepoch') AS day_iso,
                CAST(strftime('%H', (timestamp + ?1) / 1000, 'unixepoch') AS INTEGER) / 4 AS slot_num,
                model,
                COUNT(*)
         FROM usage_events
         WHERE timestamp >= ?2 AND timestamp < ?3 AND turns > 0
         GROUP BY day_iso, slot_num, model
         ORDER BY day_iso, slot_num, COUNT(*) DESC, model",
    )?;
    let mut rows = stmt.query(params![
        period.tz_offset_ms,
        period.midnight(period.start_day),
        period.end_ms,
    ])?;
    while let Some(row) = rows.next()? {
        let day: String = row.get(0)?;
        let slot: i64 = row.get(1)?;
        let model: String = row.get(2)?;
        bucket_models
            .entry((day, slot))
            .or_default()
            .push(UsageBreakdownItem {
                color: palette_color(&model),
                id: model.clone(),
                name: model,
                value: row.get(3)?,
            });
    }

    let days: Vec<i64> = (period.start_day..=period.today).collect();
    let row_labels = SLOT4H_ROW_LABELS.iter().map(|s| (*s).to_owned()).collect();
    let mut column_labels = Vec::new();
    for (col, &day) in days.iter().enumerate() {
        if col % 6 == 0 || col == days.len() - 1 {
            column_labels.push(UsageHeatmapColumnLabel {
                col,
                label: format_short_date(day),
            });
        }
    }

    let mut max_value = 0;
    let mut total = 0;
    let mut cells = Vec::with_capacity(days.len() * 6);
    for &day in &days {
        let date = format_iso_date(day);
        for slot in 0..6i64 {
            let outside_range = day == period.today && slot * 4 > period.now_hour;
            let breakdown = if outside_range {
                Vec::new()
            } else {
                bucket_models
                    .remove(&(date.clone(), slot))
                    .unwrap_or_default()
            };
            let count: i64 = breakdown.iter().map(|item| item.value).sum();
            max_value = max_value.max(count);
            total += count;
            cells.push(UsageHeatmapCell {
                date: date.clone(),
                slot_label: Some(format!("{:02}:00–{:02}:00", slot * 4, (slot + 1) * 4)),
                total: count,
                level: 0,
                is_peak: false,
                outside_range,
                breakdown,
            });
        }
    }
    finalize_levels(&mut cells, max_value);

    Ok(UsageHeatmapData {
        range: UsageRange::Month,
        granularity: UsageHeatmapGranularity::Slot4h,
        start_date: format_iso_date(period.start_day),
        end_date: format_iso_date(period.today),
        page: 0,
        page_count: 1,
        columns: days.len() as i64,
        rows: 6,
        weeks: 5,
        row_labels,
        column_labels,
        max_value,
        total,
        cells,
        overview: summary,
    })
}

/// 总量：26 周 × 7 天 = 182 格（历史超 26 周时分段翻页）。
fn build_all_daily_heatmap(
    conn: &Connection,
    period: &Period,
    requested_page: u32,
    summary: UsageOverview,
) -> rusqlite::Result<UsageHeatmapData> {
    let first_monday = monday(period.start_day);
    let last_monday = monday(period.today);
    let all_weeks = (last_monday - first_monday) / 7 + 1;
    let page_count = (all_weeks + HEATMAP_PAGE_WEEKS - 1) / HEATMAP_PAGE_WEEKS;
    let page = i64::from(requested_page).min(page_count - 1);
    let last_sunday = last_monday + 6 - page * HEATMAP_PAGE_WEEKS * 7;
    let grid_start = first_monday.max(last_sunday + 1 - HEATMAP_PAGE_WEEKS * 7);
    let start = period.start_day.max(grid_start);
    let end = period.today.min(last_sunday);
    let weeks = (last_sunday + 1 - grid_start) / 7;

    let mut day_models = HashMap::<String, Vec<UsageBreakdownItem>>::new();
    let mut stmt = conn.prepare_cached(
        "SELECT date((timestamp + ?1) / 1000, 'unixepoch') AS day_iso, model, COUNT(*)
         FROM usage_events
         WHERE timestamp >= ?2 AND timestamp < ?3 AND turns > 0
         GROUP BY day_iso, model
         ORDER BY day_iso, COUNT(*) DESC, model",
    )?;
    let mut rows = stmt.query(params![
        period.tz_offset_ms,
        period.midnight(start),
        period.midnight(end + 1).min(period.end_ms),
    ])?;
    while let Some(row) = rows.next()? {
        let day: String = row.get(0)?;
        let model: String = row.get(1)?;
        day_models.entry(day).or_default().push(UsageBreakdownItem {
            color: palette_color(&model),
            id: model.clone(),
            name: model,
            value: row.get(2)?,
        });
    }

    let mut max_value = 0;
    let mut total = 0;
    let mut cells: Vec<_> = (grid_start..=last_sunday)
        .map(|day| {
            let date = format_iso_date(day);
            let outside_range = !(start..=end).contains(&day);
            let breakdown = if outside_range {
                Vec::new()
            } else {
                day_models.remove(&date).unwrap_or_default()
            };
            let count = breakdown.iter().map(|item| item.value).sum();
            max_value = max_value.max(count);
            total += count;
            UsageHeatmapCell {
                date,
                slot_label: None,
                total: count,
                level: 0,
                is_peak: false,
                outside_range,
                breakdown,
            }
        })
        .collect();
    finalize_levels(&mut cells, max_value);

    let row_labels = DAY_ROW_LABELS.iter().map(|s| (*s).to_owned()).collect();
    let mut column_labels = Vec::new();
    let mut last_month = 0u32;
    for col in 0..(weeks as usize) {
        let (_, month, _) = civil_from_days(grid_start + (col as i64) * 7);
        if month != last_month {
            last_month = month;
            column_labels.push(UsageHeatmapColumnLabel {
                col,
                label: SHORT_MONTHS[(month as usize).saturating_sub(1)].to_owned(),
            });
        }
    }

    Ok(UsageHeatmapData {
        range: UsageRange::All,
        granularity: UsageHeatmapGranularity::Day,
        start_date: format_iso_date(start),
        end_date: format_iso_date(end),
        page,
        page_count,
        columns: weeks,
        rows: 7,
        weeks,
        row_labels,
        column_labels,
        max_value,
        total,
        cells,
        overview: summary,
    })
}

fn finalize_levels(cells: &mut [UsageHeatmapCell], max_value: i64) {
    for cell in cells {
        cell.level = heat_level(cell.total, max_value);
        cell.is_peak = max_value > 0 && cell.total == max_value;
    }
}

fn overview(conn: &Connection, start: i64, end: i64) -> rusqlite::Result<UsageOverview> {
    let mut summary = conn.query_row(
        "SELECT COUNT(CASE WHEN turns > 0 THEN 1 END),
                COUNT(CASE WHEN turns > 0 AND status = 'success' THEN 1 END),
                SUM(input_tokens), SUM(output_tokens), SUM(total_tokens),
                SUM(CASE WHEN cache_read_tokens IS NOT NULL AND input_tokens > 0
                         THEN cache_read_tokens END),
                SUM(CASE WHEN cache_read_tokens IS NOT NULL AND input_tokens > 0
                         THEN input_tokens END)
         FROM usage_events WHERE timestamp >= ?1 AND timestamp < ?2",
        params![start, end],
        |row| {
            let cache_read: Option<i64> = row.get(5)?;
            let cache_input: Option<i64> = row.get(6)?;
            Ok(UsageOverview {
                calls: row.get(0)?,
                successful_calls: row.get(1)?,
                input_tokens: row.get(2)?,
                output_tokens: row.get(3)?,
                total_tokens: row.get(4)?,
                cache_rate: cache_rate(cache_input, cache_read),
                cache_read_tokens: cache_read,
                costs: Vec::new(),
                previous: None,
            })
        },
    )?;
    let mut stmt = conn.prepare_cached(
        "SELECT SUM(cost_amount), cost_currency, MAX(cost_estimated)
         FROM usage_events
         WHERE timestamp >= ?1 AND timestamp < ?2 AND cost_amount IS NOT NULL
         GROUP BY cost_currency
         ORDER BY cost_currency",
    )?;
    summary.costs = stmt
        .query_map(params![start, end], |row| {
            Ok(UsageCost {
                amount: row.get(0)?,
                currency: row.get(1)?,
                estimated: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(summary)
}

fn previous_overview(
    conn: &Connection,
    start: i64,
    end: i64,
) -> rusqlite::Result<Option<UsageOverviewPrevious>> {
    let (calls, total_tokens, cache_read, cache_input): (
        i64,
        Option<i64>,
        Option<i64>,
        Option<i64>,
    ) = conn.query_row(
        "SELECT COUNT(CASE WHEN turns > 0 THEN 1 END),
                SUM(total_tokens),
                SUM(CASE WHEN cache_read_tokens IS NOT NULL AND input_tokens > 0
                         THEN cache_read_tokens END),
                SUM(CASE WHEN cache_read_tokens IS NOT NULL AND input_tokens > 0
                         THEN input_tokens END)
         FROM usage_events WHERE timestamp >= ?1 AND timestamp < ?2",
        params![start, end],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    if calls == 0 && total_tokens.is_none() {
        return Ok(None);
    }
    Ok(Some(UsageOverviewPrevious {
        calls,
        total_tokens,
        cache_rate: cache_rate(cache_input, cache_read),
    }))
}

pub(crate) fn query_calls(
    index: &SessionIndex,
    query: &UsageCallsQuery,
) -> Result<UsageCallsPage, String> {
    query_calls_at(index, query, current_unix_ms())
}

fn query_calls_at(
    index: &SessionIndex,
    query: &UsageCallsQuery,
    now_ms: i64,
) -> Result<UsageCallsPage, String> {
    index
        .with_connection(|conn| {
            let period = Period::for_range(conn, query.range, query.tz_offset_minutes, now_ms)?;
            let Some((start, end)) = period.bounds(query.date.as_deref()) else {
                return Ok(UsageCallsPage::default());
            };
            let total: i64 = conn.query_row(
                "SELECT COUNT(*) FROM usage_events
                 WHERE timestamp >= ?1 AND timestamp < ?2 AND turns > 0",
                params![start, end],
                |row| row.get(0),
            )?;
            let page = i64::from(query.page).min((total - 1).max(0) / CALLS_PAGE_SIZE);
            let mut stmt = conn.prepare_cached(
                "SELECT u.path, u.entry_id, u.timestamp, u.model,
                        u.input_tokens, u.output_tokens, u.total_tokens, u.cache_read_tokens,
                        u.duration_ms, u.cost_amount, u.cost_currency, u.cost_estimated, u.status,
                        CASE WHEN s.kind = 'main' THEN s.path ELSE p.path END,
                        CASE WHEN s.kind = 'main' THEN s.id ELSE p.id END,
                        CASE WHEN s.kind = 'main' THEN s.workspace ELSE p.workspace END,
                        s.kind = 'subagent'
                 FROM usage_events u JOIN sessions s ON s.path = u.path
                 LEFT JOIN sessions p
                   ON p.path = (
                     SELECT p2.path FROM sessions p2
                     WHERE s.kind = 'subagent' AND p2.kind = 'main' AND p2.id = s.parent_session_id
                     ORDER BY p2.updated_at DESC, p2.path DESC
                     LIMIT 1
                   )
                 WHERE u.timestamp >= ?1 AND u.timestamp < ?2 AND u.turns > 0
                 ORDER BY u.timestamp DESC, u.path DESC, u.entry_id DESC LIMIT ?3 OFFSET ?4",
            )?;
            let calls = stmt
                .query_map(
                    params![start, end, CALLS_PAGE_SIZE, page * CALLS_PAGE_SIZE],
                    |row| {
                        let path: String = row.get(0)?;
                        let entry_id: String = row.get(1)?;
                        let input: Option<i64> = row.get(4)?;
                        let output: Option<i64> = row.get(5)?;
                        let duration_ms: Option<i64> = row.get(8)?;
                        let cost = match row.get::<_, Option<f64>>(9)? {
                            Some(amount) => Some(UsageCost {
                                amount,
                                currency: row.get(10)?,
                                estimated: row.get(11)?,
                            }),
                            None => None,
                        };
                        Ok(UsageCall {
                            id: format!("{path}:{entry_id}"),
                            timestamp: row.get(2)?,
                            model: row.get(3)?,
                            input,
                            output,
                            total: row.get(6)?,
                            tokens_per_second: output
                                .zip(duration_ms.filter(|&ms| ms > 0))
                                .map(|(tokens, ms)| tokens as f64 * 1000.0 / ms as f64),
                            cache_rate: cache_rate(input, row.get(7)?),
                            cost,
                            status: row.get(12)?,
                            session: match (
                                row.get::<_, Option<String>>(13)?,
                                row.get::<_, Option<String>>(14)?,
                                row.get::<_, Option<String>>(15)?,
                            ) {
                                (Some(path), Some(id), Some(workspace)) => Some(UsageSessionRef {
                                    path,
                                    id,
                                    workspace,
                                }),
                                _ => None,
                            },
                            subagent: row.get(16)?,
                        })
                    },
                )?
                .collect::<rusqlite::Result<_>>()?;
            Ok(UsageCallsPage { calls, page, total })
        })
        .map_err(|e| e.to_string())
}

fn cache_rate(input: Option<i64>, cache_read: Option<i64>) -> Option<f64> {
    input
        .filter(|&tokens| tokens > 0)
        .zip(cache_read)
        .map(|(input, cached)| cached as f64 / input as f64)
}

fn current_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn monday(day: i64) -> i64 {
    day - (day + 3).rem_euclid(7)
}

fn heat_level(value: i64, max_value: i64) -> u8 {
    if value == 0 {
        return 0;
    }
    let ratio = value as f64 / max_value as f64;
    if ratio >= 0.92 {
        5
    } else if ratio >= 0.68 {
        4
    } else if ratio >= 0.42 {
        3
    } else if ratio >= 0.18 {
        2
    } else {
        1
    }
}

fn palette_color(model: &str) -> &'static str {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in model.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    BREAKDOWN_PALETTE[(hash % BREAKDOWN_PALETTE.len() as u64) as usize]
}

/// 自 1970-01-01 的天数 → 公历 `(year, month, day)`（Howard Hinnant `civil_from_days`）。
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    (year, month as u32, day as u32)
}

fn format_iso_date(days_since_epoch: i64) -> String {
    let (year, month, day) = civil_from_days(days_since_epoch);
    format!("{year:04}-{month:02}-{day:02}")
}

fn format_short_date(days_since_epoch: i64) -> String {
    let (_, month, day) = civil_from_days(days_since_epoch);
    format!("{month:02}/{day:02}")
}

#[derive(Default)]
pub(crate) struct ParsedUsage {
    pub(crate) input: Option<i64>,
    pub(crate) output: Option<i64>,
    pub(crate) total: Option<i64>,
    pub(crate) cache_read: Option<i64>,
    pub(crate) cost: Option<UsageCost>,
}

pub(crate) fn parse_usage(usage: Option<&Value>) -> ParsedUsage {
    let Some(u) = usage.and_then(Value::as_object) else {
        return ParsedUsage::default();
    };
    let count = |key| u.get(key).and_then(Value::as_i64).filter(|&v| v >= 0);
    let cache_read = count("cacheRead");
    let input = count("input").map(|v| {
        v.saturating_add(cache_read.unwrap_or_default())
            .saturating_add(count("cacheWrite").unwrap_or_default())
    });
    let output = count("output");
    let total = count("totalTokens").or_else(|| {
        input
            .zip(output)
            .map(|(input, output)| input.saturating_add(output))
    });
    let cost = u.get("cost").and_then(Value::as_object).and_then(|c| {
        let amount = c.get("total").and_then(Value::as_f64)?;
        let from_provider = c
            .get("totalFromProvider")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !amount.is_finite() || amount < 0.0 || (amount == 0.0 && !from_provider) {
            return None;
        }
        let currency = c
            .get("currency")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("USD")
            .to_ascii_uppercase();
        Some(UsageCost {
            amount,
            currency,
            estimated: !from_provider,
        })
    });
    ParsedUsage {
        input,
        output,
        total,
        cache_read,
        cost,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::tests::TempDir;
    use serde_json::json;

    const NOW: &str = "2026-11-24T04:00:00.000Z"; // Tokyo (UTC+9): 2026-11-24 13:00
    const TOKYO: i64 = 540;

    fn time(iso: &str) -> i64 {
        parse_iso_millis(iso).unwrap()
    }

    fn message(id: &str, model: &str, timestamp: i64, stop: &str, usage: Value) -> Value {
        json!({
            "type": "message",
            "id": id,
            "message": {
                "role": "assistant", "model": model, "timestamp": timestamp,
                "stopReason": stop, "usage": usage
            }
        })
    }

    fn index(dir: &TempDir, entries: impl IntoIterator<Item = Value>) -> SessionIndex {
        let header = json!({
            "type": "session", "version": 3, "id": "s1", "cwd": "E:\\work",
            "timestamp": "2024-04-03T01:00:00.000Z"
        });
        let content = std::iter::once(header)
            .chain(entries)
            .map(|entry| format!("{entry}\r\n"))
            .collect::<String>();
        std::fs::write(dir.0.join("session.jsonl"), content).unwrap();
        let index = SessionIndex::open_in_memory(&dir.0).unwrap();
        assert!(index.sync_all().unwrap());
        index
    }

    fn heatmap(index: &SessionIndex, range: UsageRange, page: u32) -> UsageHeatmapData {
        query_heatmap_at(
            index,
            &UsageHeatmapQuery {
                range,
                page,
                tz_offset_minutes: TOKYO,
            },
            time(NOW),
        )
        .unwrap()
    }

    fn calls(
        index: &SessionIndex,
        range: UsageRange,
        date: Option<&str>,
        page: u32,
    ) -> UsageCallsPage {
        query_calls_at(
            index,
            &UsageCallsQuery {
                range,
                page,
                date: date.map(str::to_owned),
                tz_offset_minutes: TOKYO,
            },
            time(NOW),
        )
        .unwrap()
    }

    #[test]
    fn subagent_calls_count_and_point_to_the_main_session() {
        let dir = TempDir::new();
        let sessions = dir.0.join("sessions");
        let subagents = dir.0.join("subagents");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::create_dir_all(subagents.join("s1")).unwrap();
        std::fs::create_dir_all(subagents.join("gone")).unwrap();
        let write = |path: std::path::PathBuf, id: &str, msg: Value| {
            let header = json!({
                "type": "session", "version": 3, "id": id, "cwd": "E:\\work",
                "timestamp": "2024-04-03T01:00:00.000Z"
            });
            std::fs::write(path, format!("{header}\n{msg}\n")).unwrap();
        };
        let at = time("2026-11-24T03:00:00.000Z");
        let usage = json!({ "input": 10, "output": 5, "totalTokens": 15 });
        write(
            sessions.join("s1.jsonl"),
            "s1",
            message("m1", "gw/m", at, "stop", usage.clone()),
        );
        write(
            subagents.join("s1").join("t1.jsonl"),
            "c1",
            message("m2", "gw/m", at + 1, "stop", usage.clone()),
        );
        // 主会话已不在索引里的子会话：调用照常计入，但没有可打开的会话
        write(
            subagents.join("gone").join("t2.jsonl"),
            "c2",
            message("m3", "gw/m", at + 2, "stop", usage),
        );
        let index = SessionIndex::open_in_memory(&sessions)
            .unwrap()
            .with_subagents_dir(&subagents);
        assert!(index.sync_all().unwrap());
        let page = calls(&index, UsageRange::All, None, 0);
        assert_eq!(page.total, 3);
        let by_model: Vec<(bool, Option<&str>)> = page
            .calls
            .iter()
            .map(|c| (c.subagent, c.session.as_ref().map(|s| s.id.as_str())))
            .collect();
        assert_eq!(
            by_model,
            vec![(true, None), (true, Some("s1")), (false, Some("s1"))]
        );
    }

    #[test]
    fn duplicate_main_session_id_does_not_duplicate_subagent_calls() {
        let dir = TempDir::new();
        let sessions = dir.0.join("sessions");
        let subagents = dir.0.join("subagents");
        let at = time("2026-11-24T03:00:00.000Z");
        let usage = json!({ "input": 100, "output": 50, "totalTokens": 150 });
        let write = |path: std::path::PathBuf, id: &str, msg: Option<Value>| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let header = json!({
                "type": "session",
                "version": 3,
                "id": id,
                "timestamp": "2026-11-24T02:00:00.000Z",
                "cwd": "E:\\work",
            });
            let mut text = format!("{header}\n");
            if let Some(m) = msg {
                text.push_str(&format!("{m}\n"));
            }
            std::fs::write(path, text).unwrap();
        };
        // 两个主会话文件共用同一会话 ID "p1"（原文件 + 副本）
        write(sessions.join("orig.jsonl"), "p1", None);
        write(sessions.join("copy.jsonl"), "p1", None);
        write(
            subagents.join("p1").join("t1.jsonl"),
            "c1",
            Some(message("m1", "gw/m", at, "stop", usage)),
        );
        let index = SessionIndex::open_in_memory(&sessions)
            .unwrap()
            .with_subagents_dir(&subagents);
        assert!(index.sync_all().unwrap());
        let page = calls(&index, UsageRange::All, None, 0);
        assert_eq!(page.total, 1);
        assert_eq!(page.calls.len(), 1);
        assert!(page.calls[0].subagent);
        assert_eq!(page.calls[0].session.as_ref().unwrap().id, "p1");
    }

    #[test]
    fn heatmap_and_calls_share_rolling_local_date_ranges_and_all_history() {
        let dir = TempDir::new();
        let index = index(
            &dir,
            [
                ("old", "2024-04-03T01:00:00.000Z"),
                ("month", "2026-10-25T15:00:00.000Z"), // Tokyo: 2026-10-26 00:00 (slot 0)
                ("before_week", "2026-11-17T14:59:59.999Z"),
                ("week", "2026-11-17T15:00:00.000Z"), // Tokyo: 2026-11-18 00:00 (hour 0)
                ("today", "2026-11-23T15:05:00.000Z"), // Tokyo: 2026-11-24 00:05 (hour 0)
                ("future", "2026-11-24T04:00:00.001Z"),
            ]
            .map(|(id, ts)| message(id, id, time(ts), "stop", Value::Null)),
        );

        // 一周：24×7 按小时网格
        let week = heatmap(&index, UsageRange::Week, 0);
        assert_eq!(week.granularity, UsageHeatmapGranularity::Hour);
        assert_eq!((week.columns, week.rows), (24, 7));
        assert_eq!(
            (&*week.start_date, &*week.end_date),
            ("2026-11-18", "2026-11-24")
        );
        assert_eq!(week.cells.len(), 168);
        // Tokyo 当前 13:00，今天 14..23 共 10 个未来小时为 outside_range
        assert_eq!(
            week.cells.iter().filter(|cell| !cell.outside_range).count(),
            158
        );
        assert_eq!(week.total, 2);
        assert_eq!(week.overview.calls, 2);
        assert_eq!(
            week.overview.previous.as_ref().map(|prev| prev.calls),
            Some(1)
        );
        assert_eq!(week.cells[0].date, "2026-11-18");
        assert_eq!(week.cells[0].slot_label.as_deref(), Some("00:00–01:00"));
        assert_eq!(week.cells[0].total, 1);
        assert_eq!(calls(&index, UsageRange::Week, None, 0).total, 2);
        let today = calls(&index, UsageRange::Week, Some("2026-11-24"), 0);
        assert_eq!(today.total, 1);
        assert_eq!(today.calls[0].model, "today");
        assert_eq!(
            calls(&index, UsageRange::Week, Some("2026-11-17"), 0).total,
            0
        );
        assert_eq!(
            calls(&index, UsageRange::All, Some("2026-02-31"), 0).total,
            0
        );

        // 一个月：30×6 按 4 小时段网格
        let month = heatmap(&index, UsageRange::Month, 0);
        assert_eq!(month.granularity, UsageHeatmapGranularity::Slot4h);
        assert_eq!((month.columns, month.rows), (30, 6));
        assert_eq!(month.start_date, "2026-10-26");
        assert_eq!(month.cells.len(), 180);
        // Tokyo 当前 13:00，今天 16–20 和 20–24 共 2 个未来时段为 outside_range
        assert_eq!(
            month
                .cells
                .iter()
                .filter(|cell| !cell.outside_range)
                .count(),
            178
        );
        assert_eq!(month.total, 4);

        // 总量：26×7 按天网格
        let all = heatmap(&index, UsageRange::All, 0);
        let earliest = heatmap(&index, UsageRange::All, u32::MAX);
        assert_eq!(all.granularity, UsageHeatmapGranularity::Day);
        assert_eq!((all.columns, all.rows), (HEATMAP_PAGE_WEEKS, 7));
        assert_eq!(all.overview.calls, 5);
        assert_eq!(all.total, 4);
        assert_eq!(all.weeks, HEATMAP_PAGE_WEEKS);
        assert_eq!(earliest.page, all.page_count - 1);
        assert_eq!(earliest.start_date, "2024-04-03");
        assert_eq!(earliest.overview.calls, 5);
        assert_eq!(earliest.total, 1);
        assert_eq!(calls(&index, UsageRange::All, None, 0).total, 5);

        std::fs::remove_file(dir.0.join("session.jsonl")).unwrap();
        assert!(index.sync_all().unwrap());
        let empty = heatmap(&index, UsageRange::All, 0);
        assert_eq!(empty.overview.calls, 0);
        assert_eq!(empty.weeks, HEATMAP_PAGE_WEEKS);
        assert!(
            empty
                .cells
                .iter()
                .filter(|cell| !cell.outside_range)
                .count()
                > 170
        );
        assert_eq!(calls(&index, UsageRange::All, None, 0).total, 0);
    }

    #[test]
    fn calls_are_paginated_with_stable_order_for_equal_timestamps() {
        let dir = TempDir::new();
        let index = index(
            &dir,
            (0..41).map(|i| {
                let model = format!("model-{i:02}");
                message(&model, &model, time(NOW) - 1, "stop", Value::Null)
            }),
        );
        let first = calls(&index, UsageRange::All, None, 0);
        let second = calls(&index, UsageRange::All, None, 1);
        let last = calls(&index, UsageRange::All, None, 10);
        assert_eq!(first.total, 41);
        assert_eq!(first.calls.len(), 20);
        assert_eq!(second.calls.len(), 20);
        assert_eq!(last.page, 2);
        assert_eq!(last.calls.len(), 1);
        assert_eq!(first.calls[0].model, "model-40");
        assert_eq!(second.calls[0].model, "model-20");
        assert_eq!(last.calls[0].model, "model-00");
    }

    #[test]
    fn measured_rate_and_cache_rate_handle_missing_data_and_separate_currencies() {
        let dir = TempDir::new();
        let ts = time(NOW) - 2000;
        let mut measured = message(
            "a",
            "measured",
            ts,
            "stop",
            json!({
                "input": 100, "output": 100, "cacheRead": 300, "cacheWrite": 100,
                "cost": { "total": 0.01, "currency": "usd" }
            }),
        );
        measured["message"]["durationMs"] = json!(2000);
        let mut zero = message(
            "b",
            "zero-cache",
            ts - 1,
            "aborted",
            json!({
                "input": 100, "output": 40, "cacheRead": 0,
                "cost": { "total": 0.2, "currency": "EUR", "totalFromProvider": true }
            }),
        );
        zero["message"]["durationMs"] = json!(0);
        let legacy = message(
            "c",
            "legacy",
            ts - 2,
            "error",
            json!({ "input": 1_000, "output": 20 }),
        );
        let cache_warm = json!({
            "type": "usage", "id": "d", "timestamp": NOW,
            "model": "measured", "usage": {
                "input": 10, "output": 0, "cacheRead": 20, "totalTokens": 30,
                "cost": { "total": 0.01, "currency": "USD", "totalFromProvider": true }
            }
        });
        let index = index(&dir, [measured, zero, legacy, cache_warm]);
        let list = calls(&index, UsageRange::All, None, 0);
        assert_eq!(list.total, 3);
        assert_eq!(list.calls[0].input, Some(500));
        assert_eq!(list.calls[0].total, Some(600));
        assert_eq!(list.calls[0].tokens_per_second, Some(50.0));
        assert_eq!(list.calls[0].cache_rate, Some(0.6));
        assert_eq!(
            list.calls[0].session.as_ref().unwrap().workspace,
            "E:\\work"
        );
        assert_eq!(list.calls[1].cache_rate, Some(0.0));
        assert_eq!(list.calls[1].tokens_per_second, None);
        assert_eq!(list.calls[1].status, "cancelled");
        assert_eq!(list.calls[2].cache_rate, None);
        assert_eq!(list.calls[2].tokens_per_second, None);
        assert_eq!(list.calls[2].status, "failed");

        let data = heatmap(&index, UsageRange::All, 0);
        assert_eq!(data.total, 3);
        assert_eq!(data.overview.successful_calls, 1);
        assert_eq!(data.overview.total_tokens, Some(1790));
        assert_eq!(data.overview.cache_rate, Some(320.0 / 630.0));
        assert_eq!(data.overview.cache_read_tokens, Some(320));
        assert!(data.overview.previous.is_none());
        assert_eq!(data.overview.costs.len(), 2);
        assert_eq!(data.overview.costs[0].currency, "EUR");
        assert!(!data.overview.costs[0].estimated);
        assert_eq!(data.overview.costs[1].amount, 0.02);
        assert!(data.overview.costs[1].estimated);
    }

    #[test]
    fn previous_period_overview_tracks_prior_week_and_month() {
        let dir = TempDir::new();
        let now_ms = time(NOW);
        let index = index(
            &dir,
            [
                // 35 天前：落入近 30 天的上一周期（today-59 .. today-30）
                ("prior_month", now_ms - 35 * DAY_MS, 200, 50, 100),
                // 9 天前：落入近 7 天的上一周期（today-13 .. today-7）以及近 30 天当前周期
                ("prior_week", now_ms - 9 * DAY_MS, 300, 60, 150),
                // 今天：落入近 7 天与近 30 天当前周期
                ("current", now_ms - 60_000, 400, 80, 200),
            ]
            .into_iter()
            .map(|(id, ts, input, output, cache_read)| {
                message(
                    id,
                    id,
                    ts,
                    "stop",
                    json!({
                        "input": input,
                        "output": output,
                        "cacheRead": cache_read,
                    }),
                )
            }),
        );

        let week = heatmap(&index, UsageRange::Week, 0);
        assert_eq!(week.overview.calls, 1);
        let week_prev = week.overview.previous.expect("week previous overview");
        assert_eq!(week_prev.calls, 1);
        assert_eq!(week_prev.total_tokens, Some(510));
        assert_eq!(week_prev.cache_rate, Some(150.0 / 450.0));

        let month = heatmap(&index, UsageRange::Month, 0);
        assert_eq!(month.overview.calls, 2);
        let month_prev = month.overview.previous.expect("month previous overview");
        assert_eq!(month_prev.calls, 1);
        assert_eq!(month_prev.total_tokens, Some(350));
        assert_eq!(month_prev.cache_rate, Some(100.0 / 300.0));

        let all = heatmap(&index, UsageRange::All, 0);
        assert_eq!(all.overview.calls, 3);
        assert!(all.overview.previous.is_none());
    }
}
