import CustomerOrderDetails from "@/pages/CustomerOrderDetails";
import { CustomerProvider } from "./contexts/CustomerContext";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/NotFound";
import { Route, Switch } from "wouter";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./contexts/ThemeContext";
import Home from "./pages/Home";
import ProductCatalog from "./pages/ProductCatalog";
import ProductDetail from "./pages/ProductDetail";
import ShoppingCart from "./pages/ShoppingCart";
import Checkout from "./pages/Checkout";
import OrderTracking from "./pages/OrderTracking";
import ShipmentTracking from "./pages/ShipmentTracking";
import AdvancedSearch from "./pages/AdvancedSearch";
import DealerProfile from "./pages/DealerProfile";
import AdminDashboard from "./pages/AdminDashboard";
import AdminProducts from "./pages/AdminProducts";
import AdminOrders from "./pages/AdminOrders";
import AdminDealers from "./pages/AdminDealers";
import AdminShipping from "./pages/AdminShipping";
import AdminInventory from "./pages/AdminInventory";
import AdminCustomers from "./pages/AdminCustomers";
import AdminCategories from "./pages/AdminCategories";
import AdminReviews from "./pages/AdminReviews";
import AdminLogin from "./pages/AdminLogin";
import SimpleCustomerLogin from "./pages/SimpleCustomerLogin";
import CustomerDashboard from "./pages/CustomerDashboard";
import DeliveryPortal from "./pages/DeliveryPortal";
import AdminDelivery from "./pages/AdminDelivery";
import DeliveryOtpNotice from "./components/DeliveryOtpNotice";
import GoogleAnalytics from "./components/GoogleAnalytics";
import Categories from "./pages/Categories";
import SalesmanOrderBooking from "./pages/SalesmanOrderBooking";
import AdminSalesmen from "./pages/AdminSalesmen";
import ProfitDashboard from "./pages/ProfitDashboard";
import { CounterBilling } from "./pages/CounterBilling";
import PrivacyPolicy from "./pages/PrivacyPolicy";
import WholesaleOrder from "./pages/WholesaleOrder";
import AdminWholesaleCatalogue from "./pages/AdminWholesaleCatalogue";

function Router() {
  return (
      <Switch>
      <Route path="/" component={Home} />
      <Route path="/products" component={ProductCatalog} />
      <Route path="/categories" component={Categories} />
      <Route path="/products/:id" component={ProductDetail} />
      <Route path="/cart" component={ShoppingCart} />
      <Route path="/checkout" component={Checkout} />
      <Route path="/privacy-policy" component={PrivacyPolicy} />
      <Route path="/orders/:id" component={OrderTracking} />
      <Route path="/shipment-tracking" component={ShipmentTracking} />
      <Route path="/search" component={AdvancedSearch} />
      <Route path="/profile" component={DealerProfile} />
      <Route path="/customer/login" component={SimpleCustomerLogin} />
      <Route path="/customer/dashboard" component={CustomerDashboard} />
      <Route path="/customer/orders/:id" component={CustomerOrderDetails} />
      <Route path="/delivery" component={DeliveryPortal} />
      <Route path="/salesman" component={SalesmanOrderBooking} />
      <Route path="/wholesale" component={WholesaleOrder} />
      <Route path="/admin/login" component={AdminLogin} />
      <Route path="/admin" component={AdminDashboard} />
      <Route path="/admin/products" component={AdminProducts} />
      <Route path="/admin/orders" component={AdminOrders} />
      <Route path="/admin/profit" component={ProfitDashboard} />
      <Route path="/admin/billing" component={CounterBilling} />
      <Route path="/admin/dealers" component={AdminDealers} />
      <Route path="/admin/salesmen" component={AdminSalesmen} />
      <Route path="/admin/shipping" component={AdminShipping} />
      <Route path="/admin/inventory" component={AdminInventory} />
      <Route path="/admin/customers" component={AdminCustomers} />
      <Route path="/admin/categories" component={AdminCategories} />
      <Route path="/admin/catalogue" component={AdminWholesaleCatalogue} />
      <Route path="/admin/reviews" component={AdminReviews} />
      <Route path="/admin/delivery" component={AdminDelivery} />
      <Route path="/404" component={NotFound} />
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light">
        <TooltipProvider>
          <Toaster />
          <GoogleAnalytics />
          <Router />
          <DeliveryOtpNotice />
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
