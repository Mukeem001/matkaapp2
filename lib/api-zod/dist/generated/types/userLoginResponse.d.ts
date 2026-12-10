import type { User } from "./user";
export interface UserLoginResponse {
    token: string;
    user: User;
}
