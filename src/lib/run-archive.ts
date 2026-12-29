// Local previews and builds without a published commit read their own files.
export function archiveUrl(path: string, base = process.env.NEXT_PUBLIC_RUN_ARCHIVE) {
  return base && path.startsWith("/runs/") ? base + path : path;
}
