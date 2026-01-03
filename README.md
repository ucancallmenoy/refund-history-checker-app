# Refund History Checker - Shopify App

A Shopify app that automatically holds fulfillment orders for customers with refund history, helping merchants review orders from customers who have previously returned items.

## Features

- **Automatic Hold**: When a new order is created, the app checks if the customer has any previous refunds
- **Fulfillment Hold**: If refunds are found, all fulfillment orders are automatically put on hold
- **Order Tagging**: Orders from customers with refund history are tagged with "On Hold, Previous Returns"
- **Manual Release**: Simple web interface to release holds after manual review
- **Smart Retry Logic**: Waits for fulfillment orders to be created before attempting to hold them

## How It Works

1. **Order Creation**: When a customer places an order, the `orders/create` webhook fires
2. **Refund History Check**: The app checks if the customer has any previous refunded orders (excluding the current order)
3. **Fulfillment Hold**: If refunds are found, the app waits for fulfillment orders to be created, then puts them on hold
4. **Order Tagging**: Orders are tagged for easy identification regardless of fulfillment hold success
5. **Manual Review**: Merchants can review and release held orders through the app interface

## Setup - Step by Step

### Step 1: Clone and Install Dependencies

```bash
npm install
```

### Step 2: Create Database

This app uses PostgreSQL via Neon. You need:
- A Neon PostgreSQL database
- Connection strings for pooled and direct connections

### Step 3: Configure Environment Variables

Create a `.env` file in the root directory with the following variables (see [.env](.env) for reference):

```bash
# Node environment
NODE_ENV=development

# Database URLs (get these from your Neon dashboard)
DATABASE_URL=postgresql://[user]:[password]@[pooler-host]/[database]?sslmode=require
DIRECT_DATABASE_URL=postgresql://[user]:[password]@[direct-host]/[database]?sslmode=require

# Shopify API Credentials (get from Shopify Partner Dashboard)
SHOPIFY_API_KEY=your-api-key
SHOPIFY_API_SECRET=your-api-secret

# Scopes for app permissions
SCOPES=read_customers,read_orders,write_orders,write_fulfillments,read_fulfillments,read_assigned_fulfillment_orders,write_assigned_fulfillment_orders

# Your app's deployment URL
SHOPIFY_APP_URL=https://your-deployed-url.netlify.app
```

**Important**: Never commit the `.env` file. It contains sensitive credentials.

### Step 4: Set Up Shopify App Configuration

Update [shopify.app.toml](shopify.app.toml) with your credentials:

```toml
client_id = "your-shopify-api-key"
application_url = "https://your-deployed-url.netlify.app"

[auth]
redirect_urls = [
  "https://your-deployed-url.netlify.app/auth/callback",
  "https://your-deployed-url.netlify.app/auth/shopify/callback",
  "https://your-deployed-url.netlify.app/api/auth/callback"
]
```

### Step 5: Initialize Database

```bash
npx prisma generate
npx prisma migrate deploy
```

### Step 6: Start Development

```bash
npm run dev
```

The app will be available at the URL specified in your `SHOPIFY_APP_URL` environment variable.

## Environment Variables Reference

| Variable | Description | Where to Get |
|----------|-------------|--------------|
| `NODE_ENV` | Node environment | Set to `development` for local dev |
| `DATABASE_URL` | Pooled PostgreSQL connection | [Neon Dashboard](https://console.neon.tech) - Pooled Connection |
| `DIRECT_DATABASE_URL` | Direct PostgreSQL connection | [Neon Dashboard](https://console.neon.tech) - Direct Connection |
| `SHOPIFY_API_KEY` | Your app's client ID | [Shopify Partner Dashboard](https://partners.shopify.com) - App Settings |
| `SHOPIFY_API_SECRET` | Your app's API secret | [Shopify Partner Dashboard](https://partners.shopify.com) - App Settings |
| `SCOPES` | Required permissions | Pre-configured for this app |
| `SHOPIFY_APP_URL` | Your deployed app URL | Your Netlify deployment URL |

## Production Deployment

### Deploy to Netlify

1. Connect your GitHub repository to Netlify
2. Set environment variables in Netlify dashboard (Settings → Environment)
3. The build command is configured in [netlify.toml](netlify.toml):
   ```
   npx prisma migrate deploy && npx prisma generate && npm run build
   ```
4. Push to main branch to trigger deployment

### Update Shopify App

Update [shopify.app.toml](shopify.app.toml) with your production URL and run:

```bash
shopify app deploy
```

## Key Features

- **Single Webhook**: Uses only `orders/create` webhook for cleaner processing
- **Retry Logic**: Automatically retries if fulfillment orders aren't ready immediately
- **Error Handling**: Gracefully handles cases where fulfillment orders don't exist (digital products, etc.)
- **Tag-Based Tracking**: Tags orders even if fulfillment hold fails, ensuring nothing is missed
- **Exclude Current Order**: Only checks previous orders for refund history, not the current order being processed

## Webhook Processing

The app processes orders when they are created:

1. Checks if auto-hold is enabled
2. Verifies the order hasn't already been processed (via tags)
3. Looks up customer's previous refund history
4. If refunds found:
   - Waits for fulfillment orders to be created (with retry logic)
   - Puts fulfillment orders on hold if they exist and are "OPEN"
   - Tags the order for tracking
5. Logs detailed processing information for debugging

## Testing Locally

- Use physical products for testing (digital products don't create fulfillment orders)
- Set products to manual fulfillment to prevent auto-fulfillment
- Check logs for detailed processing information
- Test with customers who have previous refunded orders
- Run `npm run dev` and use the app in development mode

## Troubleshooting

- **Database connection fails**: Verify `DATABASE_URL` and `DIRECT_DATABASE_URL` in [.env](.env)
- **Shopify authentication fails**: Check `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` match your app settings
- **Webhooks not firing**: Ensure `SHOPIFY_APP_URL` is publicly accessible and matches your [shopify.app.toml](shopify.app.toml)