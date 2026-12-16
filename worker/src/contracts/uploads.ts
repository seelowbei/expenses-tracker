export type UploadsDto = {
  /** null: no daily limit (the owner). 0: uploads are off. */
  limit: number | null;
  used: number;
  resetsAt: string;
};
