/** `GET /api/me` → `uploads`: slots used today in Singapore, uploads in flight included. */
export type UploadsDto = {
  /** null: no daily limit (the owner). 0: uploads are off. */
  limit: number | null;
  used: number;
  /** The next 00:00 in Singapore, ISO-8601 UTC. */
  resetsAt: string;
};
