import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";
import { csrfMiddleware } from "../_shared/csrf.ts";

// Allowed origins for CORS - restrict to known domains
const allowedOrigins = [
  'https://interiorofai.com',
  'https://www.interiorofai.com',
  'https://aiinteriorstudio.lovable.app',
  'http://localhost:5173',
  'http://localhost:8080',
];

function getCorsHeaders(req: Request) {
  const origin = req.headers.get('origin') || '';
  const isAllowed = allowedOrigins.some(allowed => origin === allowed || origin.endsWith('.lovable.app'));
  
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : allowedOrigins[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-csrf-token',
    'Access-Control-Allow-Credentials': 'true',
  };
}

const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

// Pricing configuration
const TIER_PRICES = {
  basic: { monthly: 900, yearly: 8640 }, // in cents
  pro: { monthly: 1900, yearly: 18240 },
  business: { monthly: 4900, yearly: 47040 }
};

const TIER_CREDITS = {
  basic: 50,
  pro: -1, // unlimited
  business: -1 // unlimited
};

// Server-side credit pack pricing - source of truth to prevent price manipulation
const CREDIT_PACKS = {
  pack_10: { credits: 10, bonus: 0, priceUsdCents: 500 },
  pack_25: { credits: 25, bonus: 5, priceUsdCents: 1000 },
  pack_60: { credits: 60, bonus: 15, priceUsdCents: 2000 },
  pack_150: { credits: 150, bonus: 50, priceUsdCents: 4500 }
};

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    if (!STRIPE_SECRET_KEY) {
      throw new Error("STRIPE_SECRET_KEY is not configured");
    }

    const stripe = new Stripe(STRIPE_SECRET_KEY, {
      apiVersion: "2023-10-16",
    });

    // Verify authentication
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseClient = createClient(
      SUPABASE_URL!,
      SUPABASE_SERVICE_ROLE_KEY!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const { data: { user }, error: authError } = await supabaseClient.auth.getUser();
    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: "Invalid token" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // CSRF validation for state-changing requests
    const csrfError = csrfMiddleware(req, user.id, corsHeaders);
    if (csrfError) {
      return csrfError;
    }

    const body = await req.json();
    const { mode, tier, billingPeriod, packId, credits, amount } = body;

    // Get or create Stripe customer from restricted payment identifiers table
    const { data: paymentIdentifier } = await supabaseClient
      .from("user_payment_identifiers")
      .select("stripe_customer_id")
      .eq("user_id", user.id)
      .single();

    let customerId = paymentIdentifier?.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        metadata: { user_id: user.id }
      });
      customerId = customer.id;

      // Insert or update the payment identifier record
      await supabaseClient
        .from("user_payment_identifiers")
        .upsert({ 
          user_id: user.id, 
          stripe_customer_id: customerId 
        }, { 
          onConflict: 'user_id' 
        });
    }

    const rawOrigin = req.headers.get("origin") || "";
    const origin = allowedOrigins.includes(rawOrigin) ? rawOrigin : "https://interiorofai.com";

    // Handle customer portal
    if (mode === "portal") {
      const portalSession = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: `${origin}/dashboard`,
      });
      return new Response(
        JSON.stringify({ url: portalSession.url }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Handle subscription checkout
    if (mode === "subscription" && tier) {
      const prices = TIER_PRICES[tier as keyof typeof TIER_PRICES];
      if (!prices) {
        return new Response(
          JSON.stringify({ error: "Invalid tier" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const priceAmount = billingPeriod === "yearly" ? prices.yearly : prices.monthly;
      const interval = billingPeriod === "yearly" ? "year" : "month";

      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        mode: "subscription",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `Interior of AI - ${tier.charAt(0).toUpperCase() + tier.slice(1)} Plan`,
                description: `${TIER_CREDITS[tier as keyof typeof TIER_CREDITS] === -1 ? "Unlimited" : TIER_CREDITS[tier as keyof typeof TIER_CREDITS]} generations per month`
              },
              unit_amount: priceAmount,
              recurring: { interval }
            },
            quantity: 1,
          }
        ],
        success_url: `${origin}/dashboard?session_id={CHECKOUT_SESSION_ID}&success=true`,
        cancel_url: `${origin}/pricing?cancelled=true`,
        metadata: {
          user_id: user.id,
          tier,
          billing_period: billingPeriod
        }
      });

      return new Response(
        JSON.stringify({ url: session.url, sessionId: session.id }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Handle credit pack purchase - SERVER-SIDE PRICE VALIDATION
    if (mode === "payment" && packId) {
      // Validate packId exists in our server-side pricing
      const pack = CREDIT_PACKS[packId as keyof typeof CREDIT_PACKS];
      if (!pack) {
        return new Response(
          JSON.stringify({ error: "Invalid credit pack" }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      // Use SERVER-SIDE price only - ignore client-provided amount
      const totalCredits = pack.credits + pack.bonus;
      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        mode: "payment",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `Interior AI Credits - ${totalCredits} Pack`,
                description: `${pack.credits} credits + ${pack.bonus} bonus credits`
              },
              unit_amount: pack.priceUsdCents // Use server-side price in cents
            },
            quantity: 1,
          }
        ],
        success_url: `${origin}/dashboard?session_id={CHECKOUT_SESSION_ID}&success=true`,
        cancel_url: `${origin}/pricing?cancelled=true`,
        metadata: {
          user_id: user.id,
          pack_id: packId,
          credits: totalCredits.toString()
        }
      });

      return new Response(
        JSON.stringify({ url: session.url, sessionId: session.id }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ error: "Invalid request" }),
      { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    console.error("Stripe checkout error:", error);
    const message = error instanceof Error ? error.message : "Internal server error";
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...getCorsHeaders(req), "Content-Type": "application/json" } }
    );
  }
});
