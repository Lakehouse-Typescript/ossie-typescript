CREATE TABLE customers(customer_id INTEGER, region VARCHAR);
INSERT INTO customers VALUES (1, 'east'), (2, 'west'), (3, 'north');
CREATE TABLE orders(order_id INTEGER, customer_id INTEGER, units INTEGER, unit_price DECIMAL(12, 2));
INSERT INTO orders VALUES (10, 1, 2, 20), (11, 1, 1, 40), (12, 2, 3, 10);
CREATE TABLE refunds(customer_id INTEGER, amount DECIMAL(12, 2));
INSERT INTO refunds VALUES (1, 5), (1, 10), (3, 7);
