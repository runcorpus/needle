import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { benchmarkSuites } from "@/lib/corpus-report";
import { loadBenchmarkPreview, previewSize } from "../benchmark-preview";

export const dynamic = "force-static";

const background = "#111111";
const green = "#5ee69c";
const muted = "#b8b8b8";
const grid = "#38433e";
const provider = "#99a8a0";
const center = { x: 840, y: 344 };
const plotRadius = 207;

function radarPoint(axis: number, fraction: number) {
  const angle = axis * 2 * Math.PI / benchmarkSuites.length - Math.PI / 2;
  return [
    Math.round(center.x + plotRadius * fraction * Math.cos(angle)),
    Math.round(center.y + plotRadius * fraction * Math.sin(angle)),
  ] as const;
}

export async function GET() {
  const fonts = join(process.cwd(), "node_modules", "geist", "dist", "fonts", "geist-sans");
  const [{ agent, providers, date, overall, scores }, regular, semibold] = await Promise.all([
    loadBenchmarkPreview(),
    readFile(join(fonts, "Geist-Regular.ttf")),
    readFile(join(fonts, "Geist-SemiBold.ttf")),
  ]);
  const rows = [...providers, agent];
  const extent = Math.max(1, ...rows.flatMap(({ shares }) => shares.map(share => share ?? 0)));
  const series = rows.map(({ engine, shares }) => {
    const points = shares.map((share, axis) => share == null ? null : radarPoint(axis, share / extent));
    const path = points.flatMap((point, axis) => {
      const next = points[(axis + 1) % benchmarkSuites.length];
      return point && next ? [`M ${point.join(" ")} L ${next.join(" ")}`] : [];
    }).join(" ");
    return { engine, points, path };
  });

  return new ImageResponse(
    (
      <div style={{ display: "flex", width: "100%", height: "100%", background, color: "#fafafa", fontFamily: "Geist" }}>
        <div style={{ display: "flex", flexDirection: "column", position: "absolute", top: 74, left: 56 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            <div style={{ display: "flex", width: 48, height: 48, position: "relative", borderRadius: 11, background: "#000", border: "2px solid #343b35" }}>
              <div style={{ position: "absolute", left: 22, top: 10, width: 12, height: 24, background: "#41c977" }} />
            </div>
            <div style={{ display: "flex", gap: 12, fontSize: 53, fontWeight: 600, letterSpacing: "-2px", lineHeight: 1 }}>
              <span>Corpus</span>
              <span style={{ color: green }}>NEEDLE</span>
            </div>
          </div>
          <div style={{ marginTop: 12, color: muted, fontSize: 28 }}>{`7-day standings · ${date}`}</div>
          <div style={{ marginTop: 57, color: green, fontSize: 152, lineHeight: 1, letterSpacing: "-8px", fontWeight: 600 }}>
            {overall}
          </div>
          <div style={{ fontSize: 34, letterSpacing: "-1px" }}>Overall share of Ultimate</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 56, fontSize: 27 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16, fontWeight: 600, color: green }}>
              <span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 44, height: 4, background: green }}>
                <span style={{ width: 16, height: 16, background: green }} />
              </span>
              {agent.engine}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 16, color: muted }}>
              <span style={{ width: 44, height: 3, background: provider }} />
              Web search APIs
            </div>
          </div>
        </div>

        <svg width={previewSize.width} height={previewSize.height} viewBox="0 0 1200 630">
          {[0.25, 0.5, 0.75, 1].map(step => (
            <polygon key={step} points={benchmarkSuites.map((_, axis) => radarPoint(axis, step / extent).join(",")).join(" ")} fill="none" stroke={step === 1 ? "#75897e" : grid} strokeWidth={step === 1 ? 2.5 : 1.5} />
          ))}
          {benchmarkSuites.map((suite, axis) => {
            const [x, y] = radarPoint(axis, 1);
            return <line key={suite} x1={center.x} y1={center.y} x2={x} y2={y} stroke={grid} strokeWidth={1.5} />;
          })}
          {series.map(({ engine, points, path }) => {
            const selected = engine === agent.engine;
            return (
              <g key={engine}>
                {selected && points.every(point => point != null) && (
                  <polygon points={points.map(point => point.join(",")).join(" ")} fill={green} fillOpacity={0.16} />
                )}
                {path && <path d={path} fill="none" stroke={selected ? green : provider} strokeOpacity={selected ? 1 : 0.3} strokeWidth={selected ? 5 : 1.7} />}
                {selected && points.map((point, axis) => {
                  if (!point) return null;
                  const [x, y] = point;
                  return <rect key={axis} x={x - 8} y={y - 8} width={16} height={16} rx={2} fill={green} stroke={background} strokeWidth={2} />;
                })}
              </g>
            );
          })}
        </svg>
        {scores.map(({ label, value }, axis) => {
          const [x, y] = radarPoint(axis, 1);
          const top = axis === 0;
          const right = axis === 1 || axis === 2;
          return (
            <div key={label} style={{
              display: "flex", flexDirection: "column", position: "absolute",
              alignItems: top ? "center" : right ? "flex-start" : "flex-end",
              width: 180, left: top ? x - 90 : right ? x + 16 : x - 196,
              top: top ? y - 83 : axis === 1 || axis === 4 ? y - 35 : y - 5,
              fontSize: 28, lineHeight: 1.1,
            }}>
              <span>{label}</span>
              <span style={{ color: value === "—" ? muted : green, fontSize: 38, fontWeight: 600 }}>{value}</span>
            </div>
          );
        })}
      </div>
    ),
    {
      ...previewSize,
      fonts: [
        { name: "Geist", data: regular, weight: 400 },
        { name: "Geist", data: semibold, weight: 600 },
      ],
    },
  );
}
