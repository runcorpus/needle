export type EveSandbox = "just-bash" | "bwrap";

export function selectedSandbox(value = process.env.NEEDLE_SANDBOX): EveSandbox {
  const name = value?.trim() || "bwrap";
  if (name === "just-bash" || name === "bwrap") return name;
  throw new Error("NEEDLE_SANDBOX must be just-bash or bwrap.");
}

export function sandboxModule(name: EveSandbox, bubblewrapModule: string) {
  const provider = name === "bwrap"
    ? `import { BubblewrapSandbox } from ${JSON.stringify(bubblewrapModule)};

export const environment = BubblewrapSandbox.environment();`
    : `import { JustBashSandbox } from "eve/sandbox/just-bash";

export const environment = JustBashSandbox.environment({ autoInstall: false });`;
  return `import { defineSandbox } from "eve/sandbox";
${provider}
export default defineSandbox(() => environment.open());
`;
}
