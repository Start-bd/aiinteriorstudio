CREATE OR REPLACE FUNCTION public.is_admin(_user_id uuid)
 RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
 SET search_path TO 'public' SET statement_timeout TO '5s'
AS $function$
BEGIN
  IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR _user_id IS DISTINCT FROM auth.uid()) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = 'admin')
    AND NOT EXISTS (SELECT 1 FROM public.profiles WHERE user_id = _user_id AND status IN ('banned','suspended'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.protect_profile_privileged_fields()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
BEGIN
  IF current_user IN ('service_role','postgres','supabase_admin') OR auth.uid() IS NULL
     OR (public.is_admin(auth.uid()) AND OLD.user_id IS DISTINCT FROM auth.uid()) THEN
    RETURN NEW;
  END IF;
  NEW.credits := OLD.credits;
  NEW.subscription_tier := OLD.subscription_tier;
  NEW.subscription_status := OLD.subscription_status;
  NEW.total_generations := OLD.total_generations;
  NEW.status := OLD.status;
  NEW.status_reason := OLD.status_reason;
  NEW.status_updated_at := OLD.status_updated_at;
  NEW.status_updated_by := OLD.status_updated_by;
  NEW.referral_code := OLD.referral_code;
  NEW.referred_by := OLD.referred_by;
  NEW.user_id := OLD.user_id;
  RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.protect_image_featured()
 RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
BEGIN
  IF current_user IN ('service_role','postgres','supabase_admin') OR auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND public.is_admin(auth.uid()) AND OLD.user_id IS DISTINCT FROM auth.uid() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.is_featured := false;
  ELSE
    NEW.is_featured := OLD.is_featured;
  END IF;
  RETURN NEW;
END $function$;