import { ApiError } from "../api-error";
import { SERVICE_BUSY } from "../service-busy";

export function exportErrorMessage(error: unknown): string {
  switch (error instanceof ApiError ? error.code : "") {
    case "export_too_large":
      return "Too many entries to export at once. Choose a shorter range or one category.";
    case "invalid_filters":
      return "Choose a valid date range covering no more than 12 calendar months.";
    case "amount_out_of_range":
      return "An amount is too large to export safely. Try a narrower date range.";
    case SERVICE_BUSY:
      return "The service is busy. Please try again later.";
    default:
      return "Couldn't export your ledger. Try again.";
  }
}
