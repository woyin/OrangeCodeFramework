import { ApiError } from './client';

/** messageOf renders any thrown value as a user readable sentence. */
export function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Unexpected error.';
}

/** codeOf returns the problem code of an ApiError or an empty string. */
export function codeOf(error: unknown): string {
  return error instanceof ApiError ? error.code : '';
}
