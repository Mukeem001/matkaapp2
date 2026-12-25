export function toIsoDateBoundary(date: string, boundary: "start" | "end"): string | undefined {
  if (!date) return undefined;

  const time = boundary === "start" ? "00:00:00.000" : "23:59:59.999";
  return new Date(`${date}T${time}+05:30`).toISOString();
}
