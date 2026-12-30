// Small Prometheus exposition: request counts and latency by route, plus gauges the app registers.
const BUCKETS = [5, 10, 25, 50, 100, 200, 400, 700, 1500, 5000];
const series = new Map<string, { count: number; sum: number; buckets: number[] }>();
const gauges = new Map<string, () => number | Promise<number>>();

export function observe(method: string, route: string, status: number, ms: number) {
  const key = `method="${method}",route="${route}",status="${Math.floor(status / 100)}xx"`;
  let s = series.get(key);
  if (!s) series.set(key, (s = { count: 0, sum: 0, buckets: BUCKETS.map(() => 0) }));
  s.count += 1;
  s.sum += ms;
  BUCKETS.forEach((b, i) => { if (ms <= b) s.buckets[i]! += 1; });
}
export const gauge = (name: string, read: () => number | Promise<number>) => gauges.set(name, read);

export async function render(): Promise<string> {
  const out = ['# TYPE http_request_duration_ms histogram'];
  for (const [labels, s] of series) {
    BUCKETS.forEach((b, i) => out.push(`http_request_duration_ms_bucket{${labels},le="${b}"} ${s.buckets[i]}`));
    out.push(`http_request_duration_ms_bucket{${labels},le="+Inf"} ${s.count}`, `http_request_duration_ms_sum{${labels}} ${s.sum.toFixed(1)}`, `http_request_duration_ms_count{${labels}} ${s.count}`);
  }
  for (const [name, read] of gauges) {
    try { out.push(`# TYPE ${name} gauge`, `${name} ${await read()}`); } catch { /* the source is down */ }
  }
  out.push('# TYPE process_resident_memory_bytes gauge', `process_resident_memory_bytes ${process.memoryUsage().rss}`);
  return out.join('\n') + '\n';
}
