import type Redis from "ioredis";
export declare const PREFIX: string;
export declare function connectRedis(prefix?: string, url?: string): Redis | null;
