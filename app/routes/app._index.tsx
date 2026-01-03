import { useState } from "react";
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
  TextField,
  Checkbox,
  Banner,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  
  try {
    // Get current settings from database
    let settings = await db.appSettings.findUnique({
      where: { shop: session.shop }
    });

    if (!settings) {
      // Create default settings if they don't exist
      settings = await db.appSettings.create({
        data: {
          shop: session.shop,
          autoHoldEnabled: true,
          tagText: "On Hold, Previous Returns"
        }
      });
    }

    return json({
      autoHoldEnabled: settings.autoHoldEnabled,
      tagText: settings.tagText,
      checkSharedAddresses: settings.checkSharedAddresses
    });
  } catch (error) {
    console.error("Error loading settings:", error);
    return json({
      autoHoldEnabled: true,
      tagText: "On Hold, Previous Returns"
    });
  }
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  
  const formData = await request.formData();
  const autoHoldEnabled = formData.get("autoHoldEnabled") === "true";
  const tagText = formData.get("tagText") as string;
  const checkSharedAddresses = formData.get("checkSharedAddresses") === "true";

  try {
    // Upsert settings in database
    await db.appSettings.upsert({
      where: { shop: session.shop },
      update: {
        autoHoldEnabled,
        tagText,
        checkSharedAddresses
      },
      create: {
        shop: session.shop,
        autoHoldEnabled,
        tagText,
        checkSharedAddresses
      }
    });

    return json({ success: true, autoHoldEnabled, tagText, checkSharedAddresses });
  } catch (error) {
    console.error("Error saving settings:", error);
    return json({ success: false, error: "Failed to save settings" });
  }
};

export default function Index() {
  const loaderData = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  
  const [autoHoldEnabled, setAutoHoldEnabled] = useState(loaderData.autoHoldEnabled);
  const [tagText, setTagText] = useState(loaderData.tagText);
  const [checkSharedAddresses, setCheckSharedAddresses] = useState(loaderData.checkSharedAddresses);

  const handleSave = () => {
    const formData = new FormData();
    formData.append("autoHoldEnabled", autoHoldEnabled.toString());
    formData.append("tagText", tagText);
    formData.append("checkSharedAddresses", checkSharedAddresses.toString());
    fetcher.submit(formData, { method: "POST" });
  };

  const isSuccess = fetcher.data?.success === true;
  const hasError = fetcher.data?.success === false;

  return (
    <Page>
      <TitleBar title="Refund History Checker" />
      <BlockStack gap="500">
        {isSuccess && (
          <Banner tone="success">Settings saved successfully!</Banner>
        )}
        {hasError && (
          <Banner tone="critical">Failed to save settings. Please try again.</Banner>
        )}
        
        <Layout>
          <Layout.Section>
            <Card>
              <BlockStack gap="500">
                <Text as="h2" variant="headingMd">
                  Auto-Hold Settings
                </Text>
                
                <Checkbox
                  label="Enable Auto-Hold for Customers with Refund History"
                  checked={autoHoldEnabled}
                  onChange={setAutoHoldEnabled}
                  helpText="When enabled, orders from customers with previous refunds will be automatically put on hold"
                />

                <Checkbox
                  label="Check Shared Shipping Addresses for Refund History"
                  checked={checkSharedAddresses}
                  onChange={setCheckSharedAddresses}
                  helpText="If enabled, also check orders with the same shipping address across different customers for refund history"
                />
                
                <TextField
                  label="Order Tag Text"
                  value={tagText}
                  onChange={setTagText}
                  helpText="This tag will be added to orders that are put on hold"
                />
                
                <InlineStack gap="300">
                  <Button 
                    variant="primary" 
                    onClick={handleSave}
                    loading={fetcher.state === "submitting"}
                  >
                    Save Settings
                  </Button>
                </InlineStack>
              </BlockStack>
            </Card>
          </Layout.Section>
          
          <Layout.Section variant="oneThird">
            <Card>
              <BlockStack gap="200">
                <Text as="h2" variant="headingMd">
                  How it works
                </Text>
                <BlockStack gap="200">
                  <Text as="p" variant="bodyMd">
                    1. When a new order is created, the app automatically checks if the customer has any previous refunds
                  </Text>
                  <Text as="p" variant="bodyMd">
                    2. If refunds are found, the fulfillment order is put on hold to prevent automatic shipping
                  </Text>
                  <Text as="p" variant="bodyMd">
                    3. A tag is added to the order for easy identification
                  </Text>
                  <Text as="p" variant="bodyMd">
                    4. You can manually release orders from hold in the "Held Orders" page
                  </Text>
                </BlockStack>
              </BlockStack>
            </Card>
          </Layout.Section>
        </Layout>
      </BlockStack>
    </Page>
  );
}