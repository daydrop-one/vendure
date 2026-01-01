# External Asset Integration: Lambda/Edge Approach

If you prefer to handle image transformations in your own infrastructure (Lambda, Cloudflare Workers, etc.) instead of using Vendure's Sharp processing, here's how to do it.

## Architecture

```
┌─────────────┐
│   Browser   │
└──────┬──────┘
       │ GET /assets/product.jpg?w=300
       ↓
┌─────────────┐
│   Vendure   │ Returns CDN URL with transform params
└──────┬──────┘
       │
       ↓
┌─────────────────────────────────┐
│  https://cdn.example.com        │
│  /transform?url=...&w=300&h=200 │
└──────┬──────────────────────────┘
       │
       ↓
┌─────────────────┐
│ Lambda / Worker │ Fetch, transform, cache, serve
└─────────────────┘
```

## Implementation Options

### Option 1: Cloudflare Images

**Pros:**
- $5/month unlimited storage
- Global CDN
- Automatic WebP/AVIF conversion
- Built-in transformation

**Setup:**
```typescript
export class CloudflareImagesStrategy implements AssetStorageStrategy {
    constructor(
        private accountId: string,
        private apiToken: string,
        private accountHash: string,
    ) {}

    // Block uploads - use Cloudflare upload API directly
    async writeFileFromBuffer() {
        throw new Error('Upload via Cloudflare Images API');
    }

    async writeFileFromStream() {
        throw new Error('Upload via Cloudflare Images API');
    }

    // These won't be called if toAbsoluteUrl is implemented
    async readFileToBuffer() {
        throw new Error('Not needed - using CDN URLs');
    }

    async readFileToStream() {
        throw new Error('Not needed - using CDN URLs');
    }

    async deleteFile(identifier: string) {
        // Call Cloudflare API to delete
        await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/images/v1/${identifier}`,
            {
                method: 'DELETE',
                headers: { 'Authorization': `Bearer ${this.apiToken}` },
            }
        );
    }

    async fileExists(identifier: string): Promise<boolean> {
        try {
            const response = await fetch(
                `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/images/v1/${identifier}`,
                {
                    headers: { 'Authorization': `Bearer ${this.apiToken}` },
                }
            );
            return response.ok;
        } catch {
            return false;
        }
    }

    /**
     * Return Cloudflare Images URLs with transformation variants
     */
    toAbsoluteUrl(request: Request, identifier: string): string {
        const query = request.query;

        // Build variant name from query params
        let variant = 'public';

        if (query.w || query.h) {
            // Cloudflare Images doesn't support arbitrary sizes
            // Map to predefined variants
            const width = Number(query.w) || 0;

            if (width <= 200) variant = 'thumbnail';
            else if (width <= 400) variant = 'small';
            else if (width <= 800) variant = 'medium';
            else variant = 'large';
        } else if (query.preset) {
            variant = String(query.preset);
        }

        // Format: https://imagedelivery.net/:account_hash/:image_id/:variant
        return `https://imagedelivery.net/${this.accountHash}/${identifier}/${variant}`;
    }
}

// Usage
ExternalAssetPlugin.init({
    storageStrategy: new CloudflareImagesStrategy(
        process.env.CLOUDFLARE_ACCOUNT_ID!,
        process.env.CLOUDFLARE_API_TOKEN!,
        process.env.CLOUDFLARE_ACCOUNT_HASH!,
    ),
    generatePreviews: false, // Cloudflare handles it
});
```

**Creating Assets:**
```typescript
// Your external system uploads to Cloudflare
const formData = new FormData();
formData.append('file', fileBlob);

const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/images/v1`,
    {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiToken}` },
        body: formData,
    }
);

const { result } = await response.json();
const imageId = result.id;

// Then create asset record in Vendure
await vendureClient.mutate({
    mutation: CREATE_ASSET_RECORD,
    variables: {
        externalId: imageId,
        source: imageId, // Just store the ID
        preview: imageId, // Same ID, different variant
    },
});
```

### Option 2: AWS Lambda + CloudFront

**Architecture:**
```
CloudFront (CDN)
    ↓
Lambda@Edge (Origin Request)
    ↓
S3 Bucket (Original Images)
```

**Lambda Function:**
```javascript
// lambda-image-transform.js
const sharp = require('sharp');
const AWS = require('aws-sdk');
const s3 = new AWS.S3();

exports.handler = async (event) => {
    const request = event.Records[0].cf.request;
    const params = request.querystring;

    // Parse transformation params
    const width = parseInt(params.w) || undefined;
    const height = parseInt(params.h) || undefined;
    const quality = parseInt(params.q) || 80;
    const format = params.format || 'original';

    // Get original from S3
    const key = request.uri.substring(1); // Remove leading /
    const original = await s3.getObject({
        Bucket: 'your-images-bucket',
        Key: key,
    }).promise();

    // Check if cached version exists
    const cacheKey = `cache/${key}_w${width}_h${height}_q${quality}.${format}`;
    try {
        const cached = await s3.getObject({
            Bucket: 'your-images-bucket',
            Key: cacheKey,
        }).promise();

        return {
            status: '200',
            headers: {
                'content-type': [{ value: `image/${format}` }],
                'cache-control': [{ value: 'max-age=31536000' }],
            },
            body: cached.Body.toString('base64'),
            bodyEncoding: 'base64',
        };
    } catch (e) {
        // Not cached, transform now
    }

    // Transform image
    let transformer = sharp(original.Body);

    if (width || height) {
        transformer = transformer.resize(width, height, {
            fit: params.mode === 'crop' ? 'cover' : 'inside',
        });
    }

    // Apply format
    switch (format) {
        case 'webp':
            transformer = transformer.webp({ quality });
            break;
        case 'avif':
            transformer = transformer.avif({ quality });
            break;
        case 'jpeg':
        case 'jpg':
            transformer = transformer.jpeg({ quality });
            break;
    }

    const transformed = await transformer.toBuffer();

    // Cache to S3
    await s3.putObject({
        Bucket: 'your-images-bucket',
        Key: cacheKey,
        Body: transformed,
        ContentType: `image/${format}`,
        CacheControl: 'max-age=31536000',
    }).promise();

    // Return transformed image
    return {
        status: '200',
        headers: {
            'content-type': [{ value: `image/${format}` }],
            'cache-control': [{ value: 'max-age=31536000' }],
        },
        body: transformed.toString('base64'),
        bodyEncoding: 'base64',
    };
};
```

**Vendure Storage Strategy:**
```typescript
export class CloudFrontS3Strategy implements AssetStorageStrategy {
    constructor(
        private cloudFrontUrl: string,
        private s3Bucket: string,
        private s3Client: S3Client,
    ) {}

    async writeFileFromBuffer(fileName: string, data: Buffer) {
        // Upload to S3
        await this.s3Client.send(new PutObjectCommand({
            Bucket: this.s3Bucket,
            Key: fileName,
            Body: data,
        }));
        return fileName;
    }

    async writeFileFromStream(fileName: string, data: Stream) {
        const chunks: Buffer[] = [];
        await new Promise((resolve, reject) => {
            data.on('data', chunk => chunks.push(chunk));
            data.on('end', resolve);
            data.on('error', reject);
        });
        return this.writeFileFromBuffer(fileName, Buffer.concat(chunks));
    }

    async readFileToBuffer(identifier: string) {
        const response = await this.s3Client.send(new GetObjectCommand({
            Bucket: this.s3Bucket,
            Key: identifier,
        }));
        return Buffer.from(await response.Body!.transformToByteArray());
    }

    async readFileToStream(identifier: string) {
        const buffer = await this.readFileToBuffer(identifier);
        const stream = new Readable();
        stream.push(buffer);
        stream.push(null);
        return stream;
    }

    async deleteFile(identifier: string) {
        await this.s3Client.send(new DeleteObjectCommand({
            Bucket: this.s3Bucket,
            Key: identifier,
        }));
    }

    async fileExists(identifier: string): Promise<boolean> {
        try {
            await this.s3Client.send(new HeadObjectCommand({
                Bucket: this.s3Bucket,
                Key: identifier,
            }));
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Return CloudFront URLs that trigger Lambda transformation
     */
    toAbsoluteUrl(request: Request, identifier: string): string {
        const query = new URLSearchParams();

        if (request.query.w) query.set('w', String(request.query.w));
        if (request.query.h) query.set('h', String(request.query.h));
        if (request.query.q) query.set('q', String(request.query.q));
        if (request.query.format) query.set('format', String(request.query.format));
        if (request.query.mode) query.set('mode', String(request.query.mode));

        const queryString = query.toString();
        return `${this.cloudFrontUrl}/${identifier}${queryString ? '?' + queryString : ''}`;
    }
}
```

### Option 3: Cloudinary

**Simplest option - managed service**

```typescript
export class CloudinaryStrategy implements AssetStorageStrategy {
    constructor(
        private cloudName: string,
        private apiKey: string,
        private apiSecret: string,
    ) {}

    async writeFileFromBuffer(fileName: string, data: Buffer) {
        // Upload to Cloudinary
        const cloudinary = require('cloudinary').v2;
        cloudinary.config({
            cloud_name: this.cloudName,
            api_key: this.apiKey,
            api_secret: this.apiSecret,
        });

        return new Promise((resolve, reject) => {
            const uploadStream = cloudinary.uploader.upload_stream(
                { public_id: fileName },
                (error: any, result: any) => {
                    if (error) reject(error);
                    else resolve(result.public_id);
                }
            );
            uploadStream.end(data);
        });
    }

    // ... other methods

    toAbsoluteUrl(request: Request, identifier: string): string {
        const { w, h, q, format, mode } = request.query;

        // Cloudinary transformation syntax
        const transforms = [];
        if (w || h) {
            const crop = mode === 'crop' ? 'fill' : 'fit';
            transforms.push(`c_${crop}`);
            if (w) transforms.push(`w_${w}`);
            if (h) transforms.push(`h_${h}`);
        }
        if (q) transforms.push(`q_${q}`);
        if (format) transforms.push(`f_${format}`);

        const transformString = transforms.join(',');

        return `https://res.cloudinary.com/${this.cloudName}/image/upload/${transformString}/${identifier}`;
    }
}
```

## Performance Comparison

| Approach | Cold Start | Warm Start | Cost (1M transforms) | Complexity |
|----------|-----------|-----------|---------------------|-----------|
| Vendure Sharp | 0ms | ~50ms | Server CPU only | Low |
| Lambda@Edge | 100-300ms | 10-30ms | ~$50-100 | Medium |
| Cloudflare Workers | 0ms | 0-5ms | $5-25 | Low |
| Cloudinary | 0ms | 10-50ms | ~$50-200 | Very Low |

## Recommendation

**For most cases:** Use Vendure's built-in Sharp processing
- Simplest setup
- No additional costs
- Fast enough for 95% of use cases
- Full control over caching

**Use Lambda/Edge if:**
- You need global edge transformation
- You have 10+ million monthly requests
- You're already using a CDN service
- You want to separate image processing from app servers

## Example: Complete Lambda Setup

See `lambda-image-transform.js` in this directory for a production-ready Lambda@Edge function that:
- Fetches originals from S3
- Transforms on-demand with Sharp
- Caches results back to S3
- Returns via CloudFront CDN
- Supports all Vendure transform parameters
