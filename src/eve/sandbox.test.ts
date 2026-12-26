import { expect, test } from "bun:test";
import { environment } from "./sandbox";

test("Eve uses the native Bubblewrap environment", () => {
  expect(environment.provider).toBe("needle-bwrap");
});
