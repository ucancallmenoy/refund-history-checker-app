import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useFetcher, useLoaderData } from "@remix-run/react";
import {
  Page,
  Layout,
  Text,
  Card,
  Button,
  BlockStack,
  InlineStack,
  DataTable,
  Badge,
  Link,
  Banner,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  
  try {
    const settings = await db.appSettings.findUnique({
      where: { shop: session.shop }
    });

    const tagText = settings?.tagText || "On Hold, Previous Returns";

    const heldOrdersFromDb = await db.heldOrder.findMany({
      where: {
        shop: session.shop,
        releasedAt: null,  
      },
      orderBy: { heldAt: 'desc' },
    });

    if (heldOrdersFromDb.length === 0) {
      const ordersResponse = await admin.graphql(`
        query getHeldOrders($query: String!) {
          orders(first: 50, query: $query) {
            edges {
              node {
                id
                name
                createdAt
                customer {
                  id
                  displayName
                  email
                }
                totalPriceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
                fulfillmentOrders(first: 10) {
                  edges {
                    node {
                      id
                      status
                    }
                  }
                }
              }
            }
          }
        }
      `, {
        variables: { query: `tag:'${tagText}'` }
      });

      const ordersData = await ordersResponse.json();
      const orders = ordersData.data?.orders?.edges || [];
      return json({ orders, tagText, source: 'shopify' });  
    }

    const enrichedOrders = await Promise.all(
      heldOrdersFromDb.map(async (dbOrder) => {
        try {
          const orderResponse = await admin.graphql(`
            query getOrderDetails($id: ID!) {
              order(id: $id) {
                id
                name
                createdAt
                customer {
                  id
                  displayName
                  email
                }
                totalPriceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
                fulfillmentOrders(first: 10) {
                  edges {
                    node {
                      id
                      status
                    }
                  }
                }
              }
            }
          `, { variables: { id: `gid://shopify/Order/${dbOrder.orderId}` } });

          const orderData = await orderResponse.json();
          return orderData.data?.order ? { node: orderData.data.order } : null;
        } catch (error) {
          console.error(`Error fetching details for order ${dbOrder.orderId}:`, error);
          return null;
        }
      })
    );

    const orders = enrichedOrders.filter(Boolean);
    return json({ orders, tagText, source: 'database' });
  } catch (error) {
    console.error("Error fetching held orders:", error);
    return json({ orders: [], tagText: "On Hold, Previous Returns", source: 'error' });
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  
  const formData = await request.formData();
  const action = formData.get("action");
  const orderId = formData.get("orderId") as string;
  const fulfillmentOrderId = formData.get("fulfillmentOrderId") as string;

  if (action === "release") {
  try {
    const heldOrder = await db.heldOrder.findUnique({
      where: {
        shop_orderId: {
          shop: session.shop,
          orderId: orderId.split('/').pop()!, 
        },
      },
    });

    if (!heldOrder) {
      return json({ success: false, error: "Held order not found in database" });
    }

    const settings = await db.appSettings.findUnique({
      where: { shop: session.shop }
    });
    const fallbackTagText = settings?.tagText || "On Hold, Previous Returns";

    const tagToRemove = heldOrder.tag || fallbackTagText; 

    // Release the fulfillment order hold
    const releaseResponse = await admin.graphql(`
      mutation fulfillmentOrderReleaseHold($id: ID!) {
        fulfillmentOrderReleaseHold(id: $id) {
          fulfillmentOrder {
            id
            status
          }
          userErrors {
            field
            message
          }
        }
      }
    `, {
      variables: {
        id: fulfillmentOrderId
      }
    });

    const releaseResult = await releaseResponse.json();
    
    if (releaseResult.data?.fulfillmentOrderReleaseHold?.userErrors?.length > 0) {
      console.error("Error releasing hold:", releaseResult.data.fulfillmentOrderReleaseHold.userErrors);
      return json({ success: false, error: "Failed to release hold" });
    }

    // Remove the hold tag and clear the note from the order
    const orderResponse = await admin.graphql(`
      query getOrder($id: ID!) {
        order(id: $id) {
          id
          tags
        }
      }
    `, {
      variables: {
        id: orderId
      }
    });

    const orderData = await orderResponse.json();
    const currentTags = orderData.data?.order?.tags || [];
    console.log(`Current tags on order ${orderId}:`, currentTags);
    console.log(`Tag to remove: "${tagToRemove}"`);

    const tagsToRemove = tagToRemove.split(',').map(tag => tag.trim());
    console.log(`Tags to remove:`, tagsToRemove);

    const updatedTags = currentTags
      .filter((tag: string) => !tagsToRemove.includes(tag)) 
      .join(', ');

    console.log(`Updated tags string: "${updatedTags}"`);

    const updateResponse = await admin.graphql(`
      mutation orderUpdate($input: OrderInput!) {
        orderUpdate(input: $input) {
          order {
            id
            tags
            note
          }
          userErrors {
            field
            message
          }
        }
      }
    `, {
      variables: {
        input: {
          id: orderId,
          tags: updatedTags,
          note: ""  
        }
      }
    });

    const updateResult = await updateResponse.json();
    if (updateResult.data?.orderUpdate?.userErrors?.length > 0) {
      console.error("Error updating order:", updateResult.data.orderUpdate.userErrors);
      return json({ success: false, error: "Failed to update order tags and note" });
    } else {
      console.log(`Successfully removed tag "${tagToRemove}" and note from order ${orderId}`);
    }

    // Mark as released in database
    try {
      await db.heldOrder.update({
        where: {
          shop_orderId: {
            shop: session.shop,
            orderId: orderId.split('/').pop()!,
          },
        },
        data: {
          releasedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      console.log(`Marked order ${orderId} as released in database`);
    } catch (error) {
      console.error("Error updating held order in database:", error);
    }

    return json({ success: true });
  } catch (error) {
    console.error("Error releasing order:", error);
    return json({ success: false, error: "Failed to release order" });
  }
}

  return json({ success: false });
};

export default function HeldOrders() {
  const { orders, tagText, source } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();

  const handleRelease = (orderId: string, fulfillmentOrderId: string) => {
    const formData = new FormData();
    formData.append("action", "release");
    formData.append("orderId", orderId);
    formData.append("fulfillmentOrderId", fulfillmentOrderId);
    fetcher.submit(formData, { method: "POST" });
  };

  const rows = orders.map((orderEdge: any) => {
    const order = orderEdge.node;
    const fulfillmentOrder = order.fulfillmentOrders.edges[0]?.node;
    const isHeld = fulfillmentOrder?.status === "ON_HOLD";
    
    return [
      <Link url={`https://admin.shopify.com/store/${order.id.split('/').pop()}/orders/${order.id.split('/').pop()}`} external>
        {order.name}
      </Link>,
      order.customer?.displayName || order.customer?.email || "Guest",
      `${order.totalPriceSet.shopMoney.amount} ${order.totalPriceSet.shopMoney.currencyCode}`,
      new Date(order.createdAt).toLocaleDateString(),
      <Badge tone={isHeld ? "warning" : "success"}>
        {isHeld ? "On Hold" : "Released"}
      </Badge>,
      isHeld ? (
        <Button 
          size="slim" 
          onClick={() => handleRelease(order.id, fulfillmentOrder.id)}
          loading={fetcher.state === "submitting"}
        >
          Release
        </Button>
      ) : (
        <Text as="span" tone="subdued">Released</Text>
      )
    ];
  });

  return (
    <Page>
      <TitleBar title="Held Orders" />
      <Layout>
        <Layout.Section>
          {fetcher.data?.success === true && (
            <Banner tone="success">Order released successfully!</Banner>
          )}
          {fetcher.data?.success === false && (
            <Banner tone="critical">{fetcher.data.error}</Banner>
          )}
          
          <Card>
            <BlockStack gap="500">
              <InlineStack align="space-between">
                <Text as="h2" variant="headingMd">
                  Orders on Hold - {tagText} (Source: {source})
                </Text>
                <Button 
                  onClick={() => window.location.reload()} 
                  variant="secondary"
                >
                  Refresh
                </Button>
              </InlineStack>
              
              {orders.length > 0 ? (
                <DataTable
                  columnContentTypes={['text', 'text', 'text', 'text', 'text', 'text']}
                  headings={['Order', 'Customer', 'Total', 'Date', 'Status', 'Action']}
                  rows={rows}
                  verticalAlign="middle"
                />
              ) : (
                <Text as="p" variant="bodyMd" tone="subdued">
                  No orders currently on hold. Orders will appear here when customers with refund history place new orders.
                </Text>
              )}
            </BlockStack>
          </Card>
        </Layout.Section>
        
        <Layout.Section variant="oneThird">
          <Card>
            <BlockStack gap="200">
              <Text as="h2" variant="headingMd">
                Quick Actions
              </Text>
              <BlockStack gap="200">
                <Text as="p" variant="bodyMd">
                  • Click "Release" to remove the hold and allow fulfillment
                </Text>
                <Text as="p" variant="bodyMd">
                  • Click the order number to view full details in Shopify Admin
                </Text>
                <Text as="p" variant="bodyMd">
                  • Orders are automatically held when customers with refund history place new orders
                </Text>
              </BlockStack>
            </BlockStack>
          </Card>
        </Layout.Section>
      </Layout>
    </Page>
  );
}