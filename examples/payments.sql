SELECT o.customer,
       AGG(o.revenue) AS revenue,
       AGG(r.refunded) AS refunded
FROM shop.orders o FULL JOIN shop.refunds r ON o.customer = r.customer
GROUP BY o.customer
ORDER BY o.customer NULLS LAST
