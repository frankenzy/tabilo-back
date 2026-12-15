-- Spec 049, R2 et traçabilité : un reçu ne se supprime pas, sauf effacement d'un compte (spec 041).
CREATE TRIGGER "OrderReceipt_no_delete" BEFORE DELETE ON "OrderReceipt"
  FOR EACH ROW EXECUTE FUNCTION tabilo_forbid_mutation();
