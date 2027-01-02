import { startErrorReporting } from "@/api/lib/error-reporting";

// The first import of src/index.ts, so an error while the other modules load is reported too.
startErrorReporting();
