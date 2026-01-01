/**
 * Complete External Asset Integration Plugin
 * Uses Vendure's built-in Sharp transformations with external CDN storage
 */

import {
    VendurePlugin,
    PluginCommonModule,
    AssetStorageStrategy,
    InjectableStrategy,
    Logger,
    RequestContext,
    ID,
    AssetService,
    EventBus,
    AssetEvent,
    OnApplicationBootstrap,
} from '@vendure/core';
import { Injectable } from '@nestjs/common';
import { Stream, Readable } from 'stream';
import { Request } from 'express';
import axios from 'axios';

const loggerCtx = 'ExternalAssetPlugin';

/**
 * Storage strategy that:
 * 1. Blocks original uploads (must use external API)
 * 2. Reads originals/previews from your CDN
 * 3. Writes transformed images back to CDN cache
 */
export class ExternalCdnStorageStrategy implements InjectableStrategy {
    constructor(
        private cdnUrl: string,
        private uploadApiUrl: string,
        private apiKey: string,
    ) {}

    async init() {
        Logger.info('External CDN storage strategy initialized', loggerCtx);
    }

    async destroy() {}

    /**
     * WRITE: Only allow caching of transformed images
     */
    async writeFileFromBuffer(fileName: string, data: Buffer): Promise<string> {
        // Allow writes only to cache directory (transformed images)
        if (fileName.includes('/cache/')) {
            try {
                const formData = new FormData();
                formData.append('file', new Blob([data]), fileName);
                formData.append('path', fileName);

                const response = await axios.post(
                    `${this.uploadApiUrl}/cache`,
                    formData,
                    {
                        headers: {
                            'Authorization': `Bearer ${this.apiKey}`,
                            'Content-Type': 'multipart/form-data',
                        },
                    }
                );

                Logger.debug(`Cached transform: ${fileName}`, loggerCtx);
                return fileName; // Return the path as identifier
            } catch (error: any) {
                Logger.error(`Failed to cache transform: ${error.message}`, loggerCtx);
                throw error;
            }
        }

        // Block original asset uploads
        throw new Error(
            'Original asset uploads are disabled. ' +
            'Use the external system API to upload assets.'
        );
    }

    async writeFileFromStream(fileName: string, data: Stream): Promise<string> {
        // Convert stream to buffer
        const chunks: Buffer[] = [];
        return new Promise((resolve, reject) => {
            data.on('data', chunk => chunks.push(chunk));
            data.on('end', async () => {
                try {
                    const buffer = Buffer.concat(chunks);
                    const identifier = await this.writeFileFromBuffer(fileName, buffer);
                    resolve(identifier);
                } catch (error) {
                    reject(error);
                }
            });
            data.on('error', reject);
        });
    }

    /**
     * READ: Fetch from CDN
     * Used for:
     * - Serving assets to browsers
     * - Loading originals for transformation
     */
    async readFileToBuffer(identifier: string): Promise<Buffer> {
        try {
            const url = `${this.cdnUrl}/${identifier}`;
            const response = await axios.get(url, {
                responseType: 'arraybuffer',
                timeout: 10000,
            });
            return Buffer.from(response.data);
        } catch (error: any) {
            Logger.error(
                `Failed to read asset ${identifier}: ${error.message}`,
                loggerCtx
            );
            throw error;
        }
    }

    async readFileToStream(identifier: string): Promise<Stream> {
        const buffer = await this.readFileToBuffer(identifier);
        const stream = new Readable();
        stream.push(buffer);
        stream.push(null);
        return stream;
    }

    /**
     * DELETE: Only delete cached transforms
     */
    async deleteFile(identifier: string): Promise<void> {
        // Only delete cache files (transforms)
        if (identifier.includes('/cache/')) {
            try {
                await axios.delete(
                    `${this.uploadApiUrl}/cache/${encodeURIComponent(identifier)}`,
                    {
                        headers: { 'Authorization': `Bearer ${this.apiKey}` },
                    }
                );
                Logger.debug(`Deleted cached transform: ${identifier}`, loggerCtx);
            } catch (error: any) {
                Logger.warn(
                    `Failed to delete cached transform ${identifier}: ${error.message}`,
                    loggerCtx
                );
            }
        }
        // Don't delete originals - external system handles that
    }

    async fileExists(fileName: string): Promise<boolean> {
        try {
            const url = `${this.cdnUrl}/${fileName}`;
            const response = await axios.head(url, { timeout: 5000 });
            return response.status === 200;
        } catch {
            return false;
        }
    }

    /**
     * OPTIONAL: Return direct CDN URLs
     * If implemented, Vendure will use these URLs in GraphQL responses
     */
    toAbsoluteUrl(request: Request, identifier: string): string {
        return `${this.cdnUrl}/${identifier}`;
    }
}

/**
 * Service to handle events and notify external system
 */
@Injectable()
export class ExternalAssetEventService implements OnApplicationBootstrap {
    constructor(
        private eventBus: EventBus,
        private webhookUrl: string,
        private apiKey: string,
    ) {}

    async onApplicationBootstrap() {
        // Notify external system when assets are deleted
        this.eventBus.ofType(AssetEvent).subscribe(async event => {
            if (event.type === 'deleted') {
                await this.notifyDeletion(event.entity);
            }
        });
    }

    private async notifyDeletion(asset: any) {
        try {
            await axios.post(
                this.webhookUrl,
                {
                    event: 'asset.deleted',
                    assetId: asset.id,
                    source: asset.source,
                    preview: asset.preview,
                    timestamp: new Date().toISOString(),
                },
                {
                    headers: { 'Authorization': `Bearer ${this.apiKey}` },
                    timeout: 5000,
                }
            );
            Logger.info(`Notified external system of deletion: ${asset.id}`, loggerCtx);
        } catch (error: any) {
            Logger.error(
                `Failed to notify external system of deletion: ${error.message}`,
                loggerCtx
            );
        }
    }
}

/**
 * Plugin configuration
 */
export interface ExternalAssetPluginOptions {
    /**
     * Base URL for your CDN (for reading assets)
     */
    cdnUrl: string;

    /**
     * Upload API URL (for caching transforms)
     */
    uploadApiUrl: string;

    /**
     * API key for authentication
     */
    apiKey: string;

    /**
     * Webhook URL to notify external system of events
     */
    webhookUrl?: string;

    /**
     * Whether to generate previews using Vendure
     * If false, your external system must provide preview URLs
     */
    generatePreviews?: boolean;
}

@VendurePlugin({
    imports: [PluginCommonModule],
    providers: [
        {
            provide: 'EXTERNAL_ASSET_OPTIONS',
            useFactory: () => ExternalAssetPlugin.options,
        },
        {
            provide: ExternalAssetEventService,
            useFactory: (options: ExternalAssetPluginOptions, eventBus: EventBus) => {
                if (options.webhookUrl) {
                    return new ExternalAssetEventService(
                        eventBus,
                        options.webhookUrl,
                        options.apiKey,
                    );
                }
                return null;
            },
            inject: ['EXTERNAL_ASSET_OPTIONS', EventBus],
        },
    ],
    configuration: (config) => {
        const options = ExternalAssetPlugin.options;

        // Configure external storage
        config.assetOptions.assetStorageStrategy = new ExternalCdnStorageStrategy(
            options.cdnUrl,
            options.uploadApiUrl,
            options.apiKey,
        );

        // Configure preview generation
        if (options.generatePreviews !== false) {
            // Use Vendure's Sharp strategy for preview generation
            const { SharpAssetPreviewStrategy } = require('@vendure/asset-server-plugin');
            config.assetOptions.assetPreviewStrategy = new SharpAssetPreviewStrategy({
                maxWidth: 1600,
                maxHeight: 1600,
                jpegOptions: { quality: 85 },
                webpOptions: { quality: 85 },
            });
        } else {
            // No preview generation - external system provides previews
            config.assetOptions.assetPreviewStrategy = {
                generatePreviewImage: async (ctx, mimeType, data) => {
                    // Return original - preview URL comes from external system
                    return data;
                }
            } as any;
        }

        return config;
    },
    compatibility: '^3.0.0',
})
export class ExternalAssetPlugin {
    static options: ExternalAssetPluginOptions;

    static init(options: ExternalAssetPluginOptions): typeof ExternalAssetPlugin {
        this.options = options;
        return ExternalAssetPlugin;
    }
}

/**
 * USAGE EXAMPLE:
 *
 * // vendure-config.ts
 * import { ExternalAssetPlugin } from './plugins/external-asset-plugin';
 * import { AssetServerPlugin } from '@vendure/asset-server-plugin';
 *
 * const config: VendureConfig = {
 *     plugins: [
 *         ExternalAssetPlugin.init({
 *             cdnUrl: 'https://cdn.example.com/assets',
 *             uploadApiUrl: 'https://api.example.com/assets',
 *             apiKey: process.env.EXTERNAL_ASSET_API_KEY!,
 *             webhookUrl: 'https://api.example.com/webhooks/vendure',
 *             generatePreviews: true, // Let Vendure generate previews
 *         }),
 *
 *         // Still need AssetServerPlugin to serve assets and handle transforms
 *         AssetServerPlugin.init({
 *             route: 'assets',
 *             assetUploadDir: path.join(__dirname, 'assets'),
 *             // Storage and preview strategies overridden by ExternalAssetPlugin
 *         }),
 *     ],
 * };
 */
