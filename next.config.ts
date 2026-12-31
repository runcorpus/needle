import type { NextConfig } from "next";

const config: NextConfig = {
  devIndicators: false,
  output: process.env.NODE_ENV === "development" ? undefined : "export",
  images: { unoptimized: true },
};

export default config;
