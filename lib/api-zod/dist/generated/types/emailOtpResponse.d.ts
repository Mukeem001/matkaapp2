export interface EmailOtpResponse {
    message: string;
    expiresInSeconds: number;
    resendAfterSeconds: number;
}
