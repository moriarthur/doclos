import { IsEmail, IsIn, IsOptional } from 'class-validator';
import type { ResetEmailLang } from '../../mail/mail.service';

// Part 4: API Specification - Forgot password DTO

export class ForgotPasswordDto {
  @IsEmail()
  email: string;

  @IsOptional()
  @IsIn(['de', 'en'])
  lang?: ResetEmailLang;
}
