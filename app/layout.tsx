import { Analytics } from "@vercel/analytics/next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { loadBenchmarkPreview } from "./benchmark-preview";
import { ReportMasthead } from "./components/report-masthead";
import { themeStorageKey } from "./theme";
import "./globals.css";

export const viewport: Viewport = {
  colorScheme: "dark light",
};

const restoreTheme = `try {
  if (localStorage.getItem(${JSON.stringify(themeStorageKey)}) === "light") {
    document.documentElement.dataset.theme = "light";
  }
} catch {}`;

const title = "Corpus NEEDLE Benchmark";
const description =
  "Compare Corpus (Agent) with live web search APIs across five suites on Keenable’s NEEDLE benchmark.";

export async function generateMetadata(): Promise<Metadata> {
  const { image } = await loadBenchmarkPreview();
  return {
    metadataBase: new URL("https://needle.corpusd.dev"),
    alternates: {
      types: {
        "text/markdown": [{ url: "/results.md", title: "Corpus NEEDLE results as Markdown" }],
      },
    },
    title: {
      default: title,
      template: "%s · Corpus NEEDLE",
    },
    description,
    openGraph: {
      type: "website",
      images: [image],
      siteName: "Corpus NEEDLE",
      title,
      description,
    },
    twitter: {
      card: "summary_large_image",
    },
  };
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: restoreTheme }} />
      </head>
      <body className="min-h-dvh">
        <ReportMasthead />
        <div className="guide-shell mx-auto w-full max-w-[1260px]">
          {children}
        </div>
        <Analytics />
      </body>
    </html>
  );
}
