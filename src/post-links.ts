export const postLinks = /https?:\/\/[^\s<>"`]+/gi;
export const trimLink = (token: string) => token.replace(/[.,!?;:\])}]+$/, '');
