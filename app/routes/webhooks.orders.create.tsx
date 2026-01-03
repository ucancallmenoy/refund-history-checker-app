import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { payload, admin, topic, shop } = await authenticate.webhook(request);
  
  console.log(`Received ${topic} webhook for ${shop}`);
  
  const order = payload as any;
  const customerId = order.customer?.id;
  
  if (!customerId) {
    console.log("No customer ID found in order");
    return new Response();
  }

  try {
    const settings = await db.appSettings.findUnique({
      where: { shop }
    });

    if (!settings || !settings.autoHoldEnabled) {
      console.log("Auto-hold is disabled");
      return new Response();
    }

    const orderCheckResponse = await admin.graphql(`
      query getOrderDetails($orderId: ID!) {
        order(id: $orderId) {
          id
          tags
          displayFulfillmentStatus
          shippingAddress {
            address1
            address2
            city
            zip
            countryCode
            firstName
            lastName
          }
        }
      }
    `, {
      variables: {
        orderId: `gid://shopify/Order/${order.id}`
      }
    });

    const orderCheckData = await orderCheckResponse.json();
    const currentTags = orderCheckData.data?.order?.tags || [];
    const fulfillmentStatus = orderCheckData.data?.order?.displayFulfillmentStatus;
    const shippingAddress = orderCheckData.data?.order?.shippingAddress;
    
    if (currentTags.includes(settings.tagText)) {
      console.log(`Order ${order.id} already processed - has tag "${settings.tagText}"`);
      return new Response();
    }

    if (fulfillmentStatus === 'ON_HOLD') {
      console.log(`Order ${order.id} already on hold`);
      return new Response();
    }

    console.log(`Order ${order.id} current fulfillment status: ${fulfillmentStatus}`);

    const hasRefundHistory = await checkCustomerRefundHistory(admin, customerId, order.id);

    console.log(`Shared address check enabled: ${settings.checkSharedAddresses}`);

    let sharedAddressHasHistory = false;
    if (!hasRefundHistory && settings.checkSharedAddresses) {
      console.log("Running shared address refund history check");
      sharedAddressHasHistory = await checkSharedAddressRefundHistory(admin, shippingAddress, order.id);
    }
    
    if (hasRefundHistory || sharedAddressHasHistory) {
      console.log(`Customer ${customerId} has refund history, processing order ${order.id}`);
      
      let fulfillmentHoldSuccess = false;
      let heldOrdersCount = 0;
      
      const fulfillmentOrders = await waitForAndHoldFulfillmentOrders(admin, order.id);
      
      if (fulfillmentOrders.length > 0) {
        console.log(`Found ${fulfillmentOrders.length} fulfillment orders for order ${order.id}`);
        
        for (const fulfillmentOrder of fulfillmentOrders) {
          const holdSuccess = await holdFulfillmentOrder(admin, fulfillmentOrder.id);
          if (holdSuccess) {
            heldOrdersCount++;
          }
        }
        
        fulfillmentHoldSuccess = heldOrdersCount > 0;
        console.log(`Successfully held ${heldOrdersCount} out of ${fulfillmentOrders.length} fulfillment orders`);
      } else {
        console.log(`No fulfillment orders found for order ${order.id}`);
      }

      await addOrderTagAndNote(admin, order.id, currentTags, settings.tagText, fulfillmentHoldSuccess);

      try {
        await db.heldOrder.upsert({
          where: {
            shop_orderId: {
              shop,
              orderId: order.id.toString(),
            },
          },
          update: {
            orderName: order.name || `#${order.id}`,
            customerId: customerId?.toString(),
            tag: settings.tagText,
            updatedAt: new Date(),
          },
          create: {
            shop,
            orderId: order.id.toString(),
            orderName: order.name || `#${order.id}`,
            customerId: customerId?.toString(),
            tag: settings.tagText,
          },
        });
        console.log(`Saved held order ${order.id} to database`);
      } catch (error) {
        console.error("Error saving held order to database:", error);
      }

      // Summary log
      if (fulfillmentHoldSuccess) {
        console.log(`Order ${order.id}: Successfully held ${heldOrdersCount} fulfillment orders and added tag`);
      } else {
        console.log(`Order ${order.id}: Tagged for manual review (no fulfillment orders found or hold failed)`);
      }

    } else {
      console.log(`Customer ${customerId} has no previous refund history, order ${order.id} proceeding normally`);
    }
  } catch (error) {
    console.error("Error processing order:", error);
  }

  return new Response();
};

async function waitForAndHoldFulfillmentOrders(admin: any, orderId: string, maxRetries = 3, delayMs = 2000): Promise<any[]> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`Attempt ${attempt}/${maxRetries}: Checking for fulfillment orders for order ${orderId}`);
    
    try {
      const fulfillmentOrdersResponse = await admin.graphql(`
        query getFulfillmentOrders($orderId: ID!) {
          order(id: $orderId) {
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
      `, {
        variables: {
          orderId: `gid://shopify/Order/${orderId}`
        }
      });

      const fulfillmentOrdersData = await fulfillmentOrdersResponse.json();
      
      if (fulfillmentOrdersData.errors) {
        console.error("GraphQL errors:", fulfillmentOrdersData.errors);
        continue;
      }

      const fulfillmentOrders = fulfillmentOrdersData.data?.order?.fulfillmentOrders?.edges || [];
      
      if (fulfillmentOrders.length > 0) {
        console.log(`Found ${fulfillmentOrders.length} fulfillment orders on attempt ${attempt}`);
        return fulfillmentOrders.map((edge: any) => edge.node);
      }
      
      if (attempt < maxRetries) {
        console.log(`No fulfillment orders found yet, waiting ${delayMs}ms before retry ${attempt + 1}/${maxRetries}`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    } catch (error) {
      console.error(`Attempt ${attempt} failed:`, error);
      if (attempt < maxRetries) {
        console.log(`Waiting ${delayMs}ms before retry ${attempt + 1}/${maxRetries}`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  
  console.log(`No fulfillment orders found after ${maxRetries} attempts`);
  return [];
}

async function checkSharedAddressRefundHistory(admin: any, shippingAddress: any, currentOrderId: string): Promise<boolean> {
  if (!shippingAddress) {
    console.log("No shipping address provided for shared check");
    return false;
  }

  const { address1, address2, city, zip, countryCode } = shippingAddress;
  if (!address1 || !city || !zip) {
    console.log("Missing required address fields (address1, city, zip) for shared check");
    return false;
  }

  // Build query with exact address fields only
  let query = `shipping_address_address1:'${address1}' AND shipping_address_city:'${city}' AND shipping_address_zip:'${zip}' AND shipping_address_country_code:'${countryCode}'`;
  if (address2) query += ` AND shipping_address_address2:'${address2}'`;

  try {
    const ordersResponse = await admin.graphql(`
      query getOrdersByAddress($query: String!) {
        orders(first: 250, query: $query) {
          edges {
            node {
              id
              refunds { id }
            }
          }
        }
      }
    `, { variables: { query } });

    const ordersData = await ordersResponse.json();
    const orders = ordersData.data?.orders?.edges || [];

    for (const orderEdge of orders) {
      const order = orderEdge.node;
      if (order.id.split('/').pop() === currentOrderId.toString()) continue;  // Skip current order
      if (order.refunds.length > 0) {
        // Fetch and compare address exactly
        try {
          const addressResponse = await admin.graphql(`
            query getOrderAddress($id: ID!) {
              order(id: $id) {
                shippingAddress {
                  address1
                  address2
                  city
                  zip
                  countryCode
                }
              }
            }
          `, { variables: { id: order.id } });
          const addressData = await addressResponse.json();
          const foundAddress = addressData.data?.order?.shippingAddress;

          if (foundAddress) {
            const isExactMatch = 
              foundAddress.address1 === address1 &&
              foundAddress.city === city &&
              foundAddress.zip === zip &&
              foundAddress.countryCode === countryCode &&
              (foundAddress.address2 || '') === (address2 || '');

            if (isExactMatch) {
              console.log(`Found exact matching address with refund history in shared address order ${order.id}`);
              return true;
            }
          }
        } catch (error) {
          console.error(`Error fetching address for order ${order.id}:`, error);
        }
      }
    }
    return false;
  } catch (error) {
    console.error("Error checking shared address refund history:", error);
    return false;
  }
}

async function holdFulfillmentOrder(admin: any, fulfillmentOrderId: string): Promise<boolean> {
  try {
    console.log(`Attempting to hold fulfillment order ${fulfillmentOrderId}`);
    
    const holdResponse = await admin.graphql(`
      mutation FulfillmentOrderHold($fulfillmentHold: FulfillmentOrderHoldInput!, $id: ID!) {
        fulfillmentOrderHold(fulfillmentHold: $fulfillmentHold, id: $id) {
          fulfillmentOrder {
            id
            status
          }
          fulfillmentHold {
            id
            reason
            reasonNotes
          }
          userErrors {
            field
            message
          }
        }
      }
    `, {
      variables: {
        id: fulfillmentOrderId,
        fulfillmentHold: {
          reason: "OTHER",
          reasonNotes: "Customer has previous refund history - requires manual review before fulfillment"
        }
      }
    });

    const holdResult = await holdResponse.json();
    
    if (holdResult.data?.fulfillmentOrderHold?.userErrors?.length > 0) {
      console.error(`Error holding fulfillment order ${fulfillmentOrderId}:`, holdResult.data.fulfillmentOrderHold.userErrors);
      return false;
    }
    
    const fulfillmentOrder = holdResult.data?.fulfillmentOrderHold?.fulfillmentOrder;
    if (fulfillmentOrder) {
      console.log(`Successfully held fulfillment order ${fulfillmentOrderId}, new status: ${fulfillmentOrder.status}`);
      return true;
    }
    
    console.error(`Unexpected response when holding fulfillment order ${fulfillmentOrderId}`);
    return false;
  } catch (error) {
    console.error(`Failed to hold fulfillment order ${fulfillmentOrderId}:`, error);
    return false;
  }
}

// Add tag and note to order
async function addOrderTagAndNote(admin: any, orderId: string, currentTags: string[], tagText: string, fulfillmentHeld: boolean) {
  try {
    const note = fulfillmentHeld 
      ? "FULFILLMENT ON HOLD: Customer has previous refund history. Fulfillment orders have been automatically held for manual review."
      : "MANUAL REVIEW REQUIRED: Customer has previous refund history. Please review before fulfilling.";
      
    const tagsToAdd = currentTags.length > 0 ? [...currentTags, tagText] : [tagText];
    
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
          id: `gid://shopify/Order/${orderId}`,
          tags: tagsToAdd.join(', '),
          note: note
        }
      }
    });

    const updateResult = await updateResponse.json();
    if (updateResult.data?.orderUpdate?.userErrors?.length > 0) {
      console.error("Error updating order:", updateResult.data.orderUpdate.userErrors);
    } else {
      console.log(`Successfully added tag "${tagText}" and note to order ${orderId}`);
    }
  } catch (error) {
    console.error("Error adding tag and note to order:", error);
  }
}

// Check customer refund history
async function checkCustomerRefundHistory(admin: any, customerId: string, currentOrderId: string): Promise<boolean> {
  try {
    const ordersResponse = await admin.graphql(`
      query getCustomerOrders($customerId: ID!) {
        customer(id: $customerId) {
          orders(first: 250) {
            edges {
              node {
                id
                createdAt
                refunds {
                  id
                  createdAt
                }
              }
            }
          }
        }
      }
    `, {
      variables: {
        customerId: `gid://shopify/Customer/${customerId}`
      }
    });

    const ordersData = await ordersResponse.json();
    
    if (ordersData.errors) {
      console.error("GraphQL errors:", ordersData.errors);
      return false;
    }

    const orders = ordersData.data?.customer?.orders?.edges || [];

    for (const orderEdge of orders) {
      const order = orderEdge.node;
      const orderNumber = order.id.split('/').pop(); 
      
      if (orderNumber === currentOrderId.toString()) {
        console.log(`Skipping current order ${currentOrderId} from refund history check`);
        continue;
      }
      
      if (order.refunds.length > 0) {
        console.log(`Found refund history in previous order ${order.id}`);
        return true;
      }
    }

    console.log(`No previous refund history found for customer ${customerId}`);
    return false;
  } catch (error) {
    console.error("Error checking refund history:", error);
    return false;
  }
}