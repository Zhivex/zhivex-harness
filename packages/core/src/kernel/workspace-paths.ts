import path from "node:path";
import { z } from "zod";

export const workspaceFilePathSchema = z.string()
  .min(1)
  .max(1024)
  .refine((value) => !value.includes("\0"), "Path cannot contain a NUL byte.")
  .refine((value) => !path.isAbsolute(value) && !/^[A-Za-z]:[\\/]/.test(value), "Path must be relative.")
  .refine((value) => {
    const segments = value.split(/[\\/]+/);
    return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
  }, "Path must be normalized and cannot contain empty, dot, or parent segments.");
