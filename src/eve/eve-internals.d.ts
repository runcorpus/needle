// Eve runtime helpers omit declarations. These contracts match the installed implementations.
declare module "*node_modules/eve/dist/src/execution/public-destination.js" {
  interface PublicDispatcher {
    close(): Promise<void>;
  }
  interface DestinationPolicy {
    allowLoopback: boolean;
  }
  export function assertPublicHostname(hostname: string, policy: DestinationPolicy): void;
  export function createPublicDispatcher(policy: DestinationPolicy): Promise<PublicDispatcher>;
  export function fetchWithDispatcher(
    url: URL,
    options: {
      readonly dispatcher: PublicDispatcher;
      readonly headers: Readonly<Record<string, string>>;
      readonly redirect: "manual";
      readonly signal: AbortSignal;
    },
  ): Promise<Response>;
  export function cancelResponseBody(response: Response): Promise<void>;
  export function readBoundedResponse(response: Response, maxResponseSize: number): Promise<Response>;
}

declare module "*node_modules/eve/dist/src/execution/web-fetch/html.js" {
  export function extractTextFromHtml(html: string): string;
}

declare module "*node_modules/eve/dist/src/shared/html-to-markdown.js" {
  export function convertHtmlToMarkdown(html: string): string;
}

declare module "*node_modules/eve/dist/src/execution/sandbox/read-file.js" {
  export function executeReadFileOnSandbox(
    sandbox: { resolvePath(path: string): string; readBinaryFile(options: { path: string }): Promise<Uint8Array | null> },
    options: { filePath: string },
  ): Promise<{ content: string }>;
}
