import { IsString, MinLength } from 'class-validator';

// Part 4: API Specification - Reset password DTO
//
// Forgot-password (Task 4): consumes the raw token from the email link. The
// token is 64-char hex, but the validator only pins the minimum length — the
// real gate is the sha256 lookup (unknown hash = 401), never a shape oracle.

export class ResetPasswordDto {
  @IsString()
  @MinLength(32)
  token: string; // 64-char hex from the email link

  @IsString()
  @MinLength(12)
  password: string; // matches RegisterDto
}
