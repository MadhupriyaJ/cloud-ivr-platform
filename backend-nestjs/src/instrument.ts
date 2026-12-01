/**
 * Loaded before anything else (first import in main.ts) so Application
 * Insights can instrument HTTP and the SQL driver as they are required.
 */
import { startTelemetry } from './common/telemetry';

startTelemetry();
