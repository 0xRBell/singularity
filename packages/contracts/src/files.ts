import { z } from 'zod';

export const FileBadgeSchema = z.enum(['shared', 'bot_home', 'private', 'services']);
export type FileBadge = z.infer<typeof FileBadgeSchema>;

export interface FileTreeEntry {
  name: string;
  path: string;
  kind: 'file' | 'directory';
  size?: number;
  modifiedAt?: string;
  badge?: FileBadge;
  isPrivate: boolean;
  children?: FileTreeEntry[];
}

export const FileTreeEntrySchema: z.ZodType<FileTreeEntry> = z.lazy(() =>
  z.object({
    name: z.string().min(1),
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    size: z.number().int().min(0).optional(),
    modifiedAt: z.string().datetime().optional(),
    badge: FileBadgeSchema.optional(),
    isPrivate: z.boolean(),
    children: z.array(FileTreeEntrySchema).optional(),
  }),
);

export const FileTreeResponseSchema = z.object({
  rootPath: z.string().min(1),
  path: z.string(),
  entries: z.array(FileTreeEntrySchema),
});
export type FileTreeResponse = z.infer<typeof FileTreeResponseSchema>;

export const ReadFileResponseSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  size: z.number().int().min(0),
  modifiedAt: z.string().datetime(),
  isPrivate: z.boolean().default(false),
  truncated: z.boolean().default(false),
});
export type ReadFileResponse = z.infer<typeof ReadFileResponseSchema>;

export const WriteFileInputSchema = z.object({
  path: z
    .string()
    .trim()
    .min(1, 'Path cannot be empty')
    .refine((value) => !value.includes('\0'), 'Path must not contain null bytes'),
  content: z.string(),
});
export type WriteFileInput = z.infer<typeof WriteFileInputSchema>;

export const WriteFileResponseSchema = z.object({
  ok: z.boolean(),
  path: z.string().min(1),
  size: z.number().int().min(0),
  modifiedAt: z.string().datetime(),
});
export type WriteFileResponse = z.infer<typeof WriteFileResponseSchema>;
