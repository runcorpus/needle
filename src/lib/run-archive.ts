// Local previews and builds without a published commit read their own files.
export function archiveUrl(path: string, base = process.env.NEXT_PUBLIC_RUN_ARCHIVE) {
  return base && path.startsWith("/runs/") ? base + path : path;
}

export function archiveBase(sha: string | undefined) {
  if (!sha) return "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Invalid Git commit for the run archive");
  return `https://raw.githubusercontent.com/runcorpus/needle/${sha}/public`;
}
