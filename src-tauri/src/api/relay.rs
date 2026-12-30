//! User-facing relay routes. Paths and verbs are fixed here, never supplied by IPC.
use super::{Client, Error, Result, User};
use crate::lang::tr;
use serde_json::{json, Value};

impl Client {
    pub async fn service_status_v2(&self, access: &str) -> Result<Value> {
        let resp = self.send_request(self.http().get(self.url("/api/v1/channel-monitor-v2/public-status")).bearer_auth(access)).await.map_err(Error::from_reqwest)?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(Error::Coded {
                code: "NOT_FOUND".into(),
                message: "HTTP 404 Not Found".into(),
            });
        }
        match Self::read_response(resp, false).await {
            Err(super::RawErr::Unauth401(_)) => Err(Error::Unauthorized),
            Err(super::RawErr::Other(e)) => Err(e),
            Ok(v) => Ok(v),
        }
    }

    pub async fn membership_info(&self, access: &str) -> Result<Value> {
        self.send(self.http().get(self.url("/api/v1/user/membership")).bearer_auth(access))
            .await
    }

    pub async fn membership_update_identity(&self, access: &str, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .put(self.url("/api/v1/user/membership/identity"))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn membership_update_overdraft(&self, access: &str, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .put(self.url("/api/v1/user/membership/overdraft"))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn payment_checkout_info(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/payment/checkout-info"))
                .bearer_auth(access),
        )
        .await
    }

    fn payment_order_body(&self, payload: &Value) -> Result<Value> {
        if !payload.is_object() {
            return Err(Error::Api(tr("订单参数必须为对象", "Order details must be an object.").into()));
        }
        let mut body = payload.clone();
        if body["is_mobile"].is_null() {
            body["is_mobile"] = json!(false);
        }
        if body["return_url"].is_null() || body["return_url"].as_str().is_some_and(|url| url.trim().is_empty()) {
            body["return_url"] = json!(self.url("/payment/result"));
        }
        Ok(body)
    }

    pub async fn payment_create_order(&self, access: &str, payload: &Value) -> Result<Value> {
        let body = self.payment_order_body(payload)?;
        self.send(
            self.http()
                .post(self.url("/api/v1/payment/orders"))
                .bearer_auth(access)
                .json(&body),
        )
        .await
    }

    pub async fn payment_order_get(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url(&format!("/api/v1/payment/orders/{id}")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn payment_order_verify(&self, access: &str, out_trade_no: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/payment/orders/verify"))
                .bearer_auth(access)
                .json(&json!({ "out_trade_no": out_trade_no })),
        )
        .await
    }

    pub async fn payment_order_resume(&self, access: &str, id: i64, payload: Option<&Value>) -> Result<Value> {
        let body = match payload {
            None | Some(Value::Null) => self.payment_order_body(&json!({}))?,
            Some(payload) => self.payment_order_body(payload)?,
        };
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/payment/orders/{id}/resume")))
                .bearer_auth(access)
                .json(&body),
        )
        .await
    }

    pub async fn payment_order_cancel(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/payment/orders/{id}/cancel")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn payment_orders_list(
        &self,
        access: &str,
        page: u32,
        page_size: u32,
        status: Option<&str>,
    ) -> Result<Value> {
        let mut req = self
            .http()
            .get(self.url("/api/v1/payment/orders/my"))
            .query(&[("page", page), ("page_size", page_size)])
            .bearer_auth(access);
        if let Some(status) = status {
            req = req.query(&[("status", status)]);
        }
        self.send(req).await
    }

    pub async fn payment_refund_request(&self, access: &str, id: i64, reason: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/payment/orders/{id}/refund-request")))
                .bearer_auth(access)
                .json(&json!({ "reason": reason })),
        )
        .await
    }

    pub async fn payment_refund_eligible_providers(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/payment/orders/refund-eligible-providers"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn usage_monthly_statement(&self, access: &str, month: &str, timezone: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/usage/monthly-statement"))
                .query(&[("month", month), ("format", "json"), ("timezone", timezone)])
                .bearer_auth(access),
        )
        .await
    }

    pub async fn usage_errors(&self, access: &str, query: &[(String, String)]) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/usage/errors"))
                .query(query)
                .bearer_auth(access),
        )
        .await
    }

    pub async fn usage_error_detail(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url(&format!("/api/v1/usage/errors/{id}")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn profile_update(&self, access: &str, payload: &Value) -> Result<User> {
        self.send(
            self.http()
                .put(self.url("/api/v1/user"))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn password_change(
        &self,
        access: &str,
        old_password: &str,
        new_password: &str,
        revoke_agent_tokens: bool,
    ) -> Result<Value> {
        let body = json!({ "old_password": old_password, "new_password": new_password, "revoke_agent_tokens": revoke_agent_tokens });
        self.send_no_redirect(
            self.no_redirect_http()
                .put(self.url("/api/v1/user/password"))
                .bearer_auth(access)
                .json(&body),
        )
        .await
    }

    pub async fn notify_email_send_code(&self, access: &str, email: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/user/notify-email/send-code"))
                .bearer_auth(access)
                .json(&json!({ "email": email })),
        )
        .await
    }

    pub async fn notify_email_verify(&self, access: &str, email: &str, code: &str) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/user/notify-email/verify"))
                .bearer_auth(access)
                .json(&json!({ "email": email, "code": code })),
        )
        .await
    }

    pub async fn notify_email_toggle(&self, access: &str, email: &str, disabled: bool) -> Result<User> {
        self.send(
            self.http()
                .put(self.url("/api/v1/user/notify-email/toggle"))
                .bearer_auth(access)
                .json(&json!({ "email": email, "disabled": disabled })),
        )
        .await
    }

    pub async fn notify_email_remove(&self, access: &str, email: &str) -> Result<Value> {
        self.send(
            self.http()
                .delete(self.url("/api/v1/user/notify-email"))
                .bearer_auth(access)
                .json(&json!({ "email": email })),
        )
        .await
    }

    pub async fn alert_webhooks_list(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/user/alert-webhooks"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn alert_webhook_create(&self, access: &str, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/user/alert-webhooks"))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn alert_webhook_update(&self, access: &str, id: i64, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .put(self.url(&format!("/api/v1/user/alert-webhooks/{id}")))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn alert_webhook_delete(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .delete(self.url(&format!("/api/v1/user/alert-webhooks/{id}")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn alert_webhook_test(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/user/alert-webhooks/{id}/test")))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn alert_settings_update(&self, access: &str, daily_spend_alert_threshold: Option<f64>) -> Result<Value> {
        self.send(
            self.http()
                .put(self.url("/api/v1/user/alert-settings"))
                .bearer_auth(access)
                .json(&json!({ "daily_spend_alert_threshold": daily_spend_alert_threshold })),
        )
        .await
    }

    pub async fn model_plaza(&self, access: Option<&str>) -> Result<Value> {
        let req = self.http().get(self.url("/api/v1/model-plaza"));
        match access {
            Some(token) => self.send(req.bearer_auth(token)).await,
            None => self.send(req).await,
        }
    }

    pub async fn partner_overview(&self, access: &str) -> Result<Value> {
        self.send(self.http().get(self.url("/api/v1/partner/overview")).bearer_auth(access))
            .await
    }

    pub async fn partner_commission_summary(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/partner/commission/summary"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn partner_commission_settlements(&self, access: &str, page: u32, page_size: u32) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/partner/commission/settlements"))
                .query(&[("page", page), ("page_size", page_size)])
                .bearer_auth(access),
        )
        .await
    }

    pub async fn partner_showcase(&self, access: &str) -> Result<Value> {
        self.send(self.http().get(self.url("/api/v1/partner/showcase")).bearer_auth(access))
            .await
    }

    pub async fn totp_step_up(&self, access: &str, code: &str) -> Result<Value> {
        self.send_no_redirect(
            self.no_redirect_http()
                .post(self.url("/api/v1/user/totp/step-up"))
                .bearer_auth(access)
                .json(&json!({ "code": code })),
        )
        .await
    }

    pub async fn gift_cards_mine(&self, access: &str) -> Result<Value> {
        self.send(
            self.http()
                .get(self.url("/api/v1/gift-cards/mine"))
                .bearer_auth(access),
        )
        .await
    }

    pub async fn gift_card_claim(&self, access: &str, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url("/api/v1/gift-cards/claim"))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn gift_card_update(&self, access: &str, id: i64, payload: &Value) -> Result<Value> {
        self.send(
            self.http()
                .patch(self.url(&format!("/api/v1/gift-cards/{id}")))
                .bearer_auth(access)
                .json(payload),
        )
        .await
    }

    pub async fn gift_card_rotate_share(&self, access: &str, id: i64) -> Result<Value> {
        self.send(
            self.http()
                .post(self.url(&format!("/api/v1/gift-cards/{id}/rotate-share")))
                .bearer_auth(access),
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::test_relay::{ok, serve};

    fn body(request: &str) -> Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    #[tokio::test]
    async fn public_monitor_v2_keeps_status_slots_without_telemetry_or_viewer_filters() {
        let status = json!({"overall":"disrupted","updated_at":"2026-12-01T00:00:00Z",
        "providers":[{"provider":"openai","status":"disrupted","slots":[
            {"bucket_start":"2026-11-30T23:30:00Z","status":"healthy"}
        ]}]});
        let (origin, seen) = serve(vec![ok(status.clone()), ok(json!([]))]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        assert_eq!(c.service_status_v2("mock").await.unwrap(), status);
        assert_eq!(c.monitors("mock").await.unwrap(), json!([]));
        let requests = seen.await.unwrap();
        assert!(requests[0].starts_with("GET /api/v1/channel-monitor-v2/public-status "));
        assert!(requests[0].contains("authorization: Bearer mock"));
        assert!(requests[1].starts_with("GET /api/v1/channel-monitors "));
    }

    #[tokio::test]
    async fn payment_defaults_use_active_origin_and_preserve_explicit_overrides() {
        let (origin, seen) = serve(vec![ok(json!({})); 9]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        c.payment_checkout_info("mock").await.unwrap();
        c.payment_create_order("mock", &json!({"amount":15})).await.unwrap();
        let custom = json!({"is_mobile":true,"return_url":"https://other.example/result"});
        c.payment_create_order("mock", &custom).await.unwrap();
        c.payment_order_get("mock", 11).await.unwrap();
        c.payment_order_verify("mock", "A-1").await.unwrap();
        c.payment_order_cancel("mock", 11).await.unwrap();
        c.payment_orders_list("mock", 2, 25, Some("pending")).await.unwrap();
        c.payment_refund_request("mock", 11, "duplicate").await.unwrap();
        c.payment_refund_eligible_providers("mock").await.unwrap();
        let calls = seen.await.unwrap();
        let paths = [
            "GET /api/v1/payment/checkout-info",
            "POST /api/v1/payment/orders",
            "POST /api/v1/payment/orders",
            "GET /api/v1/payment/orders/11",
            "POST /api/v1/payment/orders/verify",
            "POST /api/v1/payment/orders/11/cancel",
            "GET /api/v1/payment/orders/my?page=2&page_size=25&status=pending",
            "POST /api/v1/payment/orders/11/refund-request",
            "GET /api/v1/payment/orders/refund-eligible-providers",
        ];
        for (call, path) in calls.iter().zip(paths) {
            assert!(call.starts_with(&format!("{path} HTTP")));
            assert!(call.contains("authorization: Bearer mock"));
        }
        assert_eq!(
            body(&calls[1]),
            json!({"amount":15,"is_mobile":false,"return_url":format!("{origin}/payment/result")})
        );
        assert_eq!(body(&calls[2]), custom);
        assert_eq!(body(&calls[4]), json!({"out_trade_no":"A-1"}));
        assert_eq!(body(&calls[7]), json!({"reason":"duplicate"}));
    }

    #[tokio::test]
    async fn payment_create_defaults_null_and_blank_fields_independently() {
        let (origin, seen) = serve(vec![ok(json!({})); 4]).await;
        let c = Client::new(&origin, "https://admin.example", "d").unwrap();
        let result_url = format!("{origin}/payment/result");
        for (url, mobile) in [
            (Value::Null, Value::Null),
            (json!(""), json!(false)),
            (json!(" \t\n　"), json!(true)),
            (json!("https://other.example/result"), Value::Null),
        ] {
            let payload = json!({"amount":15, "return_url":url, "is_mobile":mobile});
            c.payment_create_order("mock", &payload).await.unwrap();
        }
        let calls = seen.await.unwrap();
        for call in &calls[..2] {
            assert_eq!(body(call), json!({"amount":15, "is_mobile":false, "return_url":result_url}));
        }
        assert_eq!(body(&calls[2]), json!({"amount":15, "is_mobile":true, "return_url":result_url}));
        assert_eq!(body(&calls[3]), json!({"amount":15, "is_mobile":false, "return_url":"https://other.example/result"}));
        assert!(matches!(c.payment_create_order("mock", &Value::Null).await, Err(Error::Api(_))));
    }

    #[tokio::test]
    async fn payment_order_resume_posts_defaults_and_overrides_and_returns_order() {
        let custom = json!({"return_url":"https://other.example/result", "is_mobile":true});
        let payloads = [
            None,
            Some(Value::Null),
            Some(json!({})),
            Some(json!({"return_url":null, "is_mobile":null})),
            Some(json!({"return_url":""})),
            Some(json!({"return_url":" \n\t "})),
            Some(custom.clone()),
        ];
        let order = json!({"order_id":42, "pay_url":"https://pay.example/checkout"});
        let (origin, seen) = serve(vec![ok(order.clone()); payloads.len()]).await;
        let c = Client::new(&origin, "https://admin.example", "d").unwrap();
        for payload in &payloads {
            assert_eq!(c.payment_order_resume("mock", 42, payload.as_ref()).await.unwrap(), order);
        }
        let calls = seen.await.unwrap();
        let defaults = json!({"return_url":format!("{origin}/payment/result"), "is_mobile":false});
        for call in &calls {
            assert!(call.starts_with("POST /api/v1/payment/orders/42/resume HTTP"));
            assert!(call.contains("authorization: Bearer mock"));
        }
        let (last, rest) = calls.split_last().unwrap();
        for call in rest {
            assert_eq!(body(call), defaults);
        }
        assert_eq!(body(last), custom);
    }

    #[tokio::test]
    async fn payment_order_resume_rejects_non_object_non_null_payloads() {
        let c = Client::new("http://127.0.0.1:0", "https://admin.example", "d").unwrap();
        for payload in [json!([]), json!(""), json!(false), json!(42)] {
            assert!(matches!(c.payment_order_resume("mock", 42, Some(&payload)).await, Err(Error::Api(_))));
        }
    }

    #[tokio::test]
    async fn member_notifications_alerts_and_step_up_match_relay_verbs_and_bodies() {
        let paths = [
            "GET /user/membership",
            "PUT /user/membership/identity",
            "POST /user/notify-email/send-code",
            "POST /user/notify-email/verify",
            "PUT /user/notify-email/toggle",
            "DELETE /user/notify-email",
            "GET /user/alert-webhooks",
            "POST /user/alert-webhooks",
            "PUT /user/alert-webhooks/5",
            "DELETE /user/alert-webhooks/5",
            "POST /user/alert-webhooks/5/test",
            "PUT /user/alert-settings",
            "POST /user/totp/step-up",
            "GET /partner/overview",
            "GET /partner/commission/summary",
            "GET /partner/commission/settlements?page=2&page_size=10",
            "GET /partner/showcase",
            "GET /usage/monthly-statement?month=2026-12&format=json&timezone=Asia%2FShanghai",
            "GET /usage/errors?page=2",
            "GET /usage/errors/7",
        ];
        let (origin, seen) = serve(vec![ok(json!({"id":7,"email":"test@example.org"})); paths.len()]).await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        let email = "test@example.org";
        let payload = json!({"name":"test"});
        c.membership_info("mock").await.unwrap();
        c.membership_update_identity("mock", &payload).await.unwrap();
        c.notify_email_send_code("mock", email).await.unwrap();
        c.notify_email_verify("mock", email, "000123").await.unwrap();
        assert_eq!(c.notify_email_toggle("mock", email, true).await.unwrap().id, 7);
        c.notify_email_remove("mock", email).await.unwrap();
        c.alert_webhooks_list("mock").await.unwrap();
        c.alert_webhook_create("mock", &payload).await.unwrap();
        c.alert_webhook_update("mock", 5, &payload).await.unwrap();
        c.alert_webhook_delete("mock", 5).await.unwrap();
        c.alert_webhook_test("mock", 5).await.unwrap();
        c.alert_settings_update("mock", None).await.unwrap();
        c.totp_step_up("mock", "000123").await.unwrap();
        c.partner_overview("mock").await.unwrap();
        c.partner_commission_summary("mock").await.unwrap();
        c.partner_commission_settlements("mock", 2, 10).await.unwrap();
        c.partner_showcase("mock").await.unwrap();
        c.usage_monthly_statement("mock", "2026-12", "Asia/Shanghai")
            .await
            .unwrap();
        c.usage_errors("mock", &[("page".into(), "2".into())]).await.unwrap();
        c.usage_error_detail("mock", 7).await.unwrap();
        let calls = seen.await.unwrap();
        for (call, expected) in calls.iter().zip(paths) {
            let (verb, path) = expected.split_once(' ').unwrap();
            assert!(call.starts_with(&format!("{verb} /api/v1{path} HTTP")), "{expected}");
            assert!(call.contains("authorization: Bearer mock"));
        }
        assert_eq!(body(&calls[1]), payload);
        assert_eq!(body(&calls[3]), json!({"email":email,"code":"000123"}));
        assert_eq!(body(&calls[4]), json!({"email":email,"disabled":true}));
        assert_eq!(body(&calls[5]), json!({"email":email}));
        assert_eq!(body(&calls[8]), payload);
        assert_eq!(body(&calls[11]), json!({"daily_spend_alert_threshold":null}));
        assert_eq!(body(&calls[12]), json!({"code":"000123"}));
    }

    #[tokio::test]
    async fn service_status_v2_marks_only_http_404_as_not_found() {
        let (origin, _) = serve(vec![
            ("404 Not Found", r#"{"code":404,"message":"找不到页面"}"#.into()),
            ("400 Bad Request", r#"{"code":400,"message":"model not found"}"#.into()),
        ])
        .await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        match c.service_status_v2("mock").await.unwrap_err() {
            Error::Coded { code, .. } => assert_eq!(code, "NOT_FOUND"),
            other => panic!("expected NOT_FOUND coded error, got {other:?}"),
        }
        match c.service_status_v2("mock").await.unwrap_err() {
            Error::Api(msg) => assert!(msg.contains("model not found")),
            other => panic!("expected Api error for 400, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn gift_card_routes_match_relay_verbs_and_bodies() {
        let (origin, seen) = serve(vec![
            ok(json!({"owned": [], "received": []})),
            ok(json!({"card": {"id": 9, "status": "used"}, "new_balance": 120.0})),
            ok(json!({"id": 9, "greeting": "万事胜意"})),
            ok(json!({"id": 9, "share_token": "tok_new"})),
        ])
        .await;
        let c = Client::new(&origin, &origin, "d").unwrap();
        c.gift_cards_mine("mock").await.unwrap();
        c.gift_card_claim("mock", &json!({"code": "CBG-1111-2222-3333"}))
            .await
            .unwrap();
        c.gift_card_update("mock", 9, &json!({"greeting": "万事胜意", "theme": "cinnabar"}))
            .await
            .unwrap();
        c.gift_card_rotate_share("mock", 9).await.unwrap();

        let calls = seen.await.unwrap();
        let expected = [
            "GET /api/v1/gift-cards/mine HTTP",
            "POST /api/v1/gift-cards/claim HTTP",
            "PATCH /api/v1/gift-cards/9 HTTP",
            "POST /api/v1/gift-cards/9/rotate-share HTTP",
        ];
        for (call, prefix) in calls.iter().zip(expected) {
            assert!(call.starts_with(prefix), "got: {call}");
            assert!(call.contains("authorization: Bearer mock"));
        }
        assert_eq!(body(&calls[1]), json!({"code": "CBG-1111-2222-3333"}));
        assert_eq!(body(&calls[2]), json!({"greeting": "万事胜意", "theme": "cinnabar"}));
    }
}
