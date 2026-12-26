import prisma from '@replayground/prisma';
import { defineConfig } from '@replayground/sdk';

export default defineConfig({ addons: [prisma()] });
