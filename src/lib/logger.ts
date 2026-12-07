
const isProduction = process.env.NODE_ENV === "production";

export function logInfo(
  message: string,
  context: Record<string, unknown> = {},
): void {
  console.log(
    JSON.stringify({
      level: "info",
      timestamp: new Date().toISOString(),
      message,
      ...context,
    }),
  );
}

export function logError(
  message: string,
  error: unknown,
  context: Record<string, unknown> = {},
): void {
  const errorDetails =
    error instanceof Error
      ? {
          name: error.name,
          ...(isProduction ? {} : { stack: error.stack }),
        }
      : {
          name: "UnknownError",
        };

  console.error(
    JSON.stringify({
      level: "error",
      timestamp: new Date().toISOString(),
      message,
      error: errorDetails,
      ...context,
    }),
  );
}
