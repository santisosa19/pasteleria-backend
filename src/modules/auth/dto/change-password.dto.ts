import { ApiProperty } from '@nestjs/swagger';
import { IsString, MinLength, ValidateBy } from 'class-validator';

const bcryptMaxBytes = 72;

function BcryptMaxBytes() {
  return ValidateBy({
    name: 'bcryptMaxBytes',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' && Buffer.byteLength(value) <= bcryptMaxBytes,
      defaultMessage: () =>
        `$property no puede superar ${bcryptMaxBytes} bytes UTF-8`,
    },
  });
}

export class ChangePasswordDto {
  @ApiProperty({
    description: 'Maximo 72 bytes UTF-8',
    minLength: 1,
    writeOnly: true,
  })
  @IsString()
  @MinLength(1)
  @BcryptMaxBytes()
  currentPassword: string;

  @ApiProperty({
    description: 'Maximo 72 bytes UTF-8',
    minLength: 12,
    writeOnly: true,
  })
  @IsString()
  @MinLength(12)
  @BcryptMaxBytes()
  newPassword: string;
}
