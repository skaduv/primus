/**
 * 把文案模板里的 `{key}` 占位符一次性替换为对应值。
 *
 * 用函数式替换且只扫描模板本身：值里的 `$&`、`$'`、`$1` 等原样保留，值里出现的 `{other}` 也不会被
 * 再次替换（用户可控的文件名、提示词、错误信息都可能含这些字符）；没有提供值的占位符原样保留。
 */
export function fillTemplate(
  template: string,
  values: Readonly<Record<string, string | number>>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}
