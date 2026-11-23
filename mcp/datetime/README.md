# 日期时间

不需要任何 Key 的第一方 MCP：

- `current_time`：任意时区的当前时间；
- `format_time`：把一个时刻（ISO 8601 或 Unix 秒）换算成指定时区的本地时间；
- `date_diff`：两个日期相差的天数。

可选填写“默认时区”（如 `Asia/Shanghai`），不指定时区时使用；留空则用系统时区。
