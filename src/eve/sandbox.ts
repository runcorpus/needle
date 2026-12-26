import { defineSandbox } from "eve/sandbox";
import { BubblewrapSandbox } from "./bubblewrap";

export const environment = BubblewrapSandbox.environment();
export default defineSandbox(() => environment.open());
