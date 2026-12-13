import { OperationError } from "@orangecode/orangeview";

/** Maps one operation failure to a safe, actionable message for the console. */
export function messageFor(error: unknown): string {
  if (error instanceof OperationError) {
    switch (error.code) {
      case "FORBIDDEN":
        return "Your role does not permit this action.";
      case "NOT_FOUND":
        return "The record no longer exists.";
      case "VALIDATION_ERROR":
        return "The submitted values are not valid.";
      case "PRECONDITION_REQUIRED":
        return "The record version is required. Reload the page.";
      case "VERSION_CONFLICT":
        return "The record changed after it was loaded. Reload and apply your change again.";
      case "ARTICLE_NOT_EDITABLE":
        return "Only a draft article can be edited or deleted.";
      case "CATEGORY_IN_USE":
        return "This category still holds articles, so it cannot be deleted.";
      case "SLUG_CONFLICT":
        return "That slug is already in use.";
      case "EMAIL_CONFLICT":
        return "That email is already registered.";
      case "INVALID_STATE_TRANSITION":
        return "The article is not in a state that allows this action.";
      case "SELF_DISABLE_FORBIDDEN":
        return "An administrator cannot disable the own account.";
      case "LAST_ADMIN_FORBIDDEN":
        return "The last active administrator cannot be disabled.";
      case "CSRF_INVALID":
        return "The session token is not valid. Reload the page.";
      case "SESSION_REVOKED":
        return "The session ended. Log in again.";
      default:
        return "The request failed. Try again.";
    }
  }
  return "The request failed. Try again.";
}
